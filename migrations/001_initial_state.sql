-- NEXORA Q — migration 001 : état applicatif central.
-- Idempotente : peut être appliquée sur une base créée par une version 1.18 à 1.22.
-- Ne pas ajouter BEGIN/COMMIT : le moteur de migration (db.js) ouvre la transaction.

CREATE TABLE IF NOT EXISTS public.nexora_app_state (
    id SMALLINT PRIMARY KEY,
    state JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT nexora_app_state_singleton CHECK (id = 1),
    CONSTRAINT nexora_app_state_object CHECK (jsonb_typeof(state) = 'object')
);

INSERT INTO public.nexora_app_state (id, state)
VALUES (
    1,
    jsonb_build_object(
        'queues', '[]'::jsonb,
        'establishments', '[]'::jsonb,
        'sessions', '[]'::jsonb
    )
)
ON CONFLICT (id) DO NOTHING;

COMMENT ON TABLE public.nexora_app_state IS
'NEXORA Q: état applicatif central stocké en JSONB. La ligne unique id=1 est lue et mise à jour par db.js.';

COMMENT ON COLUMN public.nexora_app_state.state IS
'NEXORA Q: données applicatives queues, establishments, sessions et paramètres de sécurité administrateur.';
