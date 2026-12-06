-- CPF recipients are natural persons; keep this distinct from professional role semantics.
ALTER TYPE public.zp_participant_type ADD VALUE IF NOT EXISTS 'individual';
