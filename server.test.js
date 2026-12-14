const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { randomUUID } = require("node:crypto");

const dataFile = path.join(os.tmpdir(), `nexora-${randomUUID()}.json`);
process.env.NEXORA_DATA_FILE = dataFile;
const { createServer } = require("../server");

let server;
let baseUrl;
let cookie;
let deviceToken;

async function request(route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  });
  return { response, body: await response.json() };
}

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataFile, { force: true });
  fs.rmSync(`${dataFile}.tmp`, { force: true });
});

test("the browser application and local assets are served by the same server", async () => {
  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /NEXORA/);

  const script = await fetch(`${baseUrl}/app.js`);
  assert.equal(script.status, 200);
  const appScript = await script.text();
  assert.match(appScript, /join-queue/);
  assert.match(appScript, /nexora_ticket_ids/);
  assert.match(appScript, /ln-CD/);

  const stylesheet = await fetch(`${baseUrl}/styl.css`);
  assert.equal(stylesheet.status, 200);
});

test("central queue lifecycle is persistent, private, and numbered across visitor sources", async () => {
  const created = await request("/api/professionals", {
    method: "POST",
    body: JSON.stringify({ name: "Service Horizon", location: "Gombe", password: "secret123" }),
  });
  assert.equal(created.response.status, 201);
  const queueId = created.body.queue.id;
  cookie = created.response.headers.get("set-cookie").split(";")[0];
  assert.equal(created.body.queue.voiceLanguage, "fr-FR");

  const unauthenticated = await request(`/api/queues/${queueId}`, { headers: { cookie: "" } });
  assert.equal(unauthenticated.response.status, 401);

  const day = await request(`/api/queues/${queueId}/day`, {
    method: "POST",
    body: JSON.stringify({
      date: new Date().toISOString().slice(0, 10),
      startTime: "08:00",
      closingTime: "23:59",
      limit: 2,
    }),
  });
  assert.equal(day.response.status, 201);

  const unsupportedVoice = await request(`/api/queues/${queueId}/settings`, {
    method: "PATCH",
    body: JSON.stringify({ voiceLanguage: "en-GB" }),
  });
  assert.equal(unsupportedVoice.response.status, 400);

  const voiceSetting = await request(`/api/queues/${queueId}/settings`, {
    method: "PATCH",
    body: JSON.stringify({ voiceLanguage: "sw-CD" }),
  });
  assert.equal(voiceSetting.body.voiceLanguage, "sw-CD");
  assert.ok(voiceSetting.body.days[0].events.some((event) => event.action === "voice_language_changed"));

  const deviceCode = await request(`/api/queues/${queueId}/device-code`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  assert.equal(deviceCode.response.status, 200);
  assert.match(deviceCode.body.code, /^[2-9A-HJ-NP-Z]{8}$/);

  const invalidDevice = await request("/api/device-sessions", {
    method: "POST",
    body: JSON.stringify({ code: "23456789" }),
  });
  assert.equal(invalidDevice.response.status, 404);

  const connectedDevice = await request("/api/device-sessions", {
    method: "POST",
    body: JSON.stringify({ code: deviceCode.body.code }),
  });
  assert.equal(connectedDevice.response.status, 200);
  deviceToken = connectedDevice.body.token;
  assert.equal((await request(`/api/device-sessions/${deviceToken}`)).body.nextNumber, "001");

  const [first, second] = await Promise.all([
    request(`/api/queues/${queueId}/visitors`, {
      method: "POST",
      body: JSON.stringify({ name: "Amina K.", source: "qr" }),
    }),
    request(`/api/queues/${queueId}/visitors`, {
      method: "POST",
      body: JSON.stringify({ name: "Benoît M.", source: "kiosk" }),
      headers: { authorization: `Bearer ${deviceToken}` },
    }),
  ]);
  assert.deepEqual([first.body.number, second.body.number].sort(), ["001", "002"]);

  const current = await request(`/api/queues/${queueId}`);
  assert.equal(current.body.waiting, 2);
  assert.deepEqual(new Set(current.body.days[0].tickets.map((ticket) => ticket.source)), new Set(["qr", "kiosk"]));
  assert.equal("passwordHash" in current.body, false);
  assert.equal("deviceCodeHash" in current.body.days[0], false);
  assert.equal(current.body.days[0].deviceSessions, undefined);
  const atCapacity = await request(`/api/queues/${queueId}/visitors`, {
    method: "POST",
    body: JSON.stringify({ name: "Dépassement de capacité" }),
  });
  assert.equal(atCapacity.response.status, 409);

  const called = await request(`/api/queues/${queueId}/tickets/${first.body.id}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "call" }),
  });
  assert.equal(called.body.days[0].tickets[0].status, "waiting");
  const calledTracking = await request(`/api/tickets/${first.body.id}`);
  assert.equal(calledTracking.body.status, "called");
  assert.equal(calledTracking.body.currentNumber, Number(first.body.number));
  assert.equal(calledTracking.body.total, 2);
  assert.ok(called.body.days[0].events.some((event) => event.action === "visitor_called"));

  const paused = await request(`/api/queues/${queueId}/pause`, {
    method: "POST",
    body: JSON.stringify({ minutes: 30 }),
  });
  assert.equal(paused.body.state, "paused");
  const pausedDeviceSession = await request(`/api/device-sessions/${deviceToken}`);
  assert.equal(pausedDeviceSession.body.state, "paused");
  const pausedSignup = await request(`/api/queues/${queueId}/visitors`, {
    method: "POST",
    body: JSON.stringify({ name: "Camille T." }),
  });
  assert.equal(pausedSignup.response.status, 409);

  const resumed = await request(`/api/queues/${queueId}/pause`, {
    method: "POST",
    body: JSON.stringify({ resume: true }),
  });
  assert.equal(resumed.body.state, "active");

  const deferred = await request(`/api/queues/${queueId}/tickets/${second.body.id}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "defer" }),
  });
  assert.equal((await request(`/api/tickets/${second.body.id}`)).body.status, "deferred");
  const recalled = await request(`/api/queues/${queueId}/tickets/${second.body.id}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "recall" }),
  });
  assert.equal(recalled.body.currentNumber, Number(second.body.number));
  assert.equal((await request(`/api/tickets/${second.body.id}`)).body.status, "called");
  assert.ok(deferred.body.days[0].events.some((event) => event.action === "visitor_deferred"));

  await request(`/api/queues/${queueId}/tickets/${first.body.id}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "call" }),
  });
  assert.equal((await request(`/api/tickets/${first.body.id}`)).body.status, "called");
  assert.equal((await request(`/api/tickets/${second.body.id}`)).body.status, "waiting");
  assert.equal((await request(`/api/tickets/${second.body.id}`)).body.currentNumber, Number(first.body.number));

  const served = await request(`/api/queues/${queueId}/tickets/${first.body.id}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "served" }),
  });
  assert.equal(served.body.served, 1);
  assert.equal(served.body.waiting, 1);

  const publicStatus = await request(`/api/queues/${queueId}/public`);
  assert.equal(publicStatus.body.waiting, 1);
  assert.equal("days" in publicStatus.body, false);

  const qr = await request(`/api/queues/${queueId}/qr`);
  if (qr.response.status === 503) {
    assert.match(qr.body.error, /module QR est absent/);
  } else {
    assert.equal(qr.response.status, 200);
    assert.match(qr.body.qr, /^data:image\/png;base64,/);
  }

  const closed = await request(`/api/queues/${queueId}/close`, {
    method: "POST",
    body: JSON.stringify({ remainingAction: "transfer" }),
  });
  assert.equal(closed.body.state, "closed");
  assert.equal(closed.body.transferred, 1);
  assert.equal(closed.body.pendingTransfers, 1);

  const disconnectedDevice = await request(`/api/device-sessions/${deviceToken}`);
  assert.equal(disconnectedDevice.response.status, 410);

  const rejectedJoin = await request(`/api/queues/${queueId}/visitors`, {
    method: "POST",
    body: JSON.stringify({ name: "Chloé T.", source: "qr" }),
  });
  assert.equal(rejectedJoin.response.status, 409);

  const closedStatus = await request(`/api/queues/${queueId}/public`);
  assert.equal(closedStatus.body.state, "closed");

  const archivedAction = await request(`/api/queues/${queueId}/tickets/${second.body.id}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "served" }),
  });
  assert.equal(archivedAction.response.status, 409);

  const nextDayInput = {
      date: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
      startTime: "08:00",
      closingTime: "23:59",
      limit: 2,
  };
  const dayStarts = await Promise.all([
    request(`/api/queues/${queueId}/day`, { method: "POST", body: JSON.stringify(nextDayInput) }),
    request(`/api/queues/${queueId}/day`, { method: "POST", body: JSON.stringify(nextDayInput) }),
  ]);
  assert.deepEqual(dayStarts.map((result) => result.response.status).sort(), [201, 409]);
  const nextDay = dayStarts.find((result) => result.response.status === 201);
  assert.equal(nextDay.body.total, 0);
  assert.equal(nextDay.body.waiting, 1);
  assert.equal(nextDay.body.carriedOver, 1);
  assert.equal(nextDay.body.days[0].tickets[0].source, "carryover");
  assert.equal(nextDay.body.days[0].tickets[0].number, 1);
  assert.equal(nextDay.body.days[0].tickets[0].name, "Benoît M.");

  const transferredTracking = await request(`/api/tickets/${second.body.id}`);
  assert.equal(transferredTracking.body.status, "transferred");
  assert.equal(transferredTracking.body.successorId, nextDay.body.days[0].tickets[0].id);

  const assignedAfterTransfer = await request(`/api/queues/${queueId}/visitors`, {
    method: "POST",
    body: JSON.stringify({ name: "Chloé T.", source: "qr" }),
  });
  assert.equal(assignedAfterTransfer.body.number, "002");

  const finishedDay = await request(`/api/queues/${queueId}/close`, {
    method: "POST",
    body: JSON.stringify({ remainingAction: "cancel" }),
  });
  assert.equal(finishedDay.body.cancelled, 2);

  const archivedEventCount = finishedDay.body.days[0].events.length;
  const postArchiveSetting = await request(`/api/queues/${queueId}/settings`, {
    method: "PATCH",
    body: JSON.stringify({ voiceLanguage: "ln-CD" }),
  });
  assert.equal(postArchiveSetting.body.days[0].events.length, archivedEventCount);
});

test("establishment owner can add, supervise and suspend an individual collaborator", async () => {
  const created = await fetch(`${baseUrl}/api/establishments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Centre Horizon", city: "Lubumbashi", commune: "Lubumbashi", quarter: "Golf", password: "owner-secret-1" }),
  });
  assert.equal(created.status, 201);
  const establishmentResult = await created.json();
  const establishmentId = establishmentResult.establishment.id;
  const ownerCookie = created.headers.get("set-cookie").split(";")[0];
  assert.equal(establishmentResult.establishment.services.length, 0);

  const addStaff = await fetch(`${baseUrl}/api/establishments/${establishmentId}/staff`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({ name: "Jean Mukendi", serviceName: "Consultation", secret: "staff-secret-1" }),
  });
  assert.equal(addStaff.status, 201);
  const added = await addStaff.json();
  assert.equal(added.establishment.staff[0].name, "Jean Mukendi");
  assert.equal("secretHash" in added.establishment.staff[0], false);
  assert.equal(added.establishment.services.length, 1);

  const staffLogin = await fetch(`${baseUrl}/api/establishment-staff-sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ establishmentId, name: "Jean Mukendi", secret: "staff-secret-1" }),
  });
  assert.equal(staffLogin.status, 200);
  const staffCookie = staffLogin.headers.get("set-cookie").split(";")[0];
  const staffSession = await staffLogin.json();
  const queueId = staffSession.queue.id;

  const startDay = await fetch(`${baseUrl}/api/queues/${queueId}/day`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: staffCookie },
    body: JSON.stringify({ date: new Date().toISOString().slice(0, 10), startTime: "08:00", closingTime: "23:59", limit: "" }),
  });
  assert.equal(startDay.status, 201);

  const ownerView = await fetch(`${baseUrl}/api/establishments/${establishmentId}`, { headers: { cookie: ownerCookie } });
  assert.equal(ownerView.status, 200);
  const ownerData = await ownerView.json();
  assert.equal(ownerData.establishment.services[0].state, "active");

  const suspended = await fetch(`${baseUrl}/api/establishments/${establishmentId}/staff/${added.staff.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({ active: false }),
  });
  assert.equal(suspended.status, 200);
  const rejectedStaffRead = await fetch(`${baseUrl}/api/queues/${queueId}`, { headers: { cookie: staffCookie } });
  assert.equal(rejectedStaffRead.status, 403);

  const reactivated = await fetch(`${baseUrl}/api/establishments/${establishmentId}/staff/${added.staff.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({ active: true }),
  });
  assert.equal(reactivated.status, 200);
  const ownerService = await fetch(`${baseUrl}/api/establishments/${establishmentId}/services/${queueId}`, { headers: { cookie: ownerCookie } });
  assert.equal(ownerService.status, 200);

  const revoked = await fetch(`${baseUrl}/api/establishments/${establishmentId}/staff/${added.staff.id}`, {
    method: "DELETE", headers: { cookie: ownerCookie },
  });
  assert.equal(revoked.status, 200);
  const rejectedLogin = await fetch(`${baseUrl}/api/establishment-staff-sessions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ establishmentId, name: "Jean Mukendi", secret: "staff-secret-1" }),
  });
  assert.equal(rejectedLogin.status, 401);
});

test("health endpoint exposes operational capabilities and security headers", async () => {
  const response = await fetch(`${baseUrl}/api/health`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.storage, "json-file");
  assert.equal(body.deploymentMode, "single-instance");
  assert.equal(body.features.pushNotifications, false);
  assert.equal(response.headers.get("content-security-policy").includes("frame-ancestors 'none'"), true);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("logout invalidates the persisted session and clears the cookie", async () => {
  const created = await request("/api/professionals", {
    method: "POST",
    body: JSON.stringify({ name: "Service Déconnexion", location: "Lubumbashi", password: "secret123" }),
  });
  assert.equal(created.response.status, 201);
  const queueId = created.body.queue.id;
  const activeCookie = created.response.headers.get("set-cookie").split(";")[0];
  const logout = await fetch(`${baseUrl}/api/logout`, { method: "POST", headers: { cookie: activeCookie } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  const after = await fetch(`${baseUrl}/api/queues/${queueId}`, { headers: { cookie: activeCookie } });
  assert.equal(after.status, 401);
});
