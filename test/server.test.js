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
  assert.match(await script.text(), /join-queue/);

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

  const first = await request(`/api/queues/${queueId}/visitors`, {
    method: "POST",
    body: JSON.stringify({ name: "Amina K.", source: "qr" }),
  });
  const second = await request(`/api/queues/${queueId}/visitors`, {
    method: "POST",
    body: JSON.stringify({ name: "Benoît M.", source: "kiosk" }),
  });
  assert.equal(first.body.number, "001");
  assert.equal(second.body.number, "002");

  const current = await request(`/api/queues/${queueId}`);
  assert.equal(current.body.waiting, 2);
  assert.equal(current.body.days[0].tickets[1].source, "kiosk");

  const called = await request(`/api/queues/${queueId}/tickets/${first.body.id}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "call" }),
  });
  assert.equal(called.body.days[0].tickets[0].status, "waiting");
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
  assert.equal(qr.response.status, 200);
  assert.match(qr.body.qr, /^data:image\/png;base64,/);

  const closed = await request(`/api/queues/${queueId}/close`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  assert.equal(closed.body.state, "closed");

  const rejectedJoin = await request(`/api/queues/${queueId}/visitors`, {
    method: "POST",
    body: JSON.stringify({ name: "Chloé T.", source: "qr" }),
  });
  assert.equal(rejectedJoin.response.status, 409);

  const closedStatus = await request(`/api/queues/${queueId}/public`);
  assert.equal(closedStatus.body.state, "closed");
});
