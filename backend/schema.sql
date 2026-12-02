create table if not exists public.recordings (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  started_at timestamptz,
  ended_at timestamptz,
  language text,
  duration_seconds double precision,
  transcript_text text not null,
  summary text not null,
  key_points jsonb not null default '[]'::jsonb,
  keywords jsonb not null default '[]'::jsonb,
  key_concepts jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.expanded_summaries (
  id uuid primary key default gen_random_uuid(),
  recording_id uuid not null references public.recordings(id) on delete cascade,
  point_index integer not null,
  point_text text not null,
  expanded_text text not null,
  model_used text,
  created_at timestamptz not null default now()
);

create index if not exists idx_expanded_summaries_recording_id
  on public.expanded_summaries(recording_id);

alter table public.recordings enable row level security;
alter table public.expanded_summaries enable row level security;
