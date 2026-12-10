-- =================================================================
-- 101: Peer review of Return Demonstrations.
--
-- A student can rate a groupmate's Return Demonstration on the same
-- skill checklist, and read what their groupmates said about theirs.
-- It is for students only: the instructor does not see it, and it never
-- counts toward a score, course grade, skill mastery or any report.
--
-- So it is kept apart from the grading tables. One row is one student's
-- review of one groupmate's assignment; nothing that scores or finalizes
-- reads it. Ratings are step id -> 'excellent' | 'satisfactory' |
-- 'needs_practice' | 'not_applicable', and skill notes are task id ->
-- text; the API checks both, because a jsonb value check would need a
-- function. A review is a draft until submitted_at is set, then locked.
--
-- Additive; re-running is safe.
-- =================================================================

create table if not exists public.return_demo_peer_reviews (
  id uuid primary key default gen_random_uuid(),
  -- The reviewee's assignment.
  assignment_id uuid not null references public.scenario_assignments(id) on delete cascade,
  reviewer_id uuid not null references public.users(id) on delete cascade,
  ratings jsonb not null default '{}'::jsonb,
  skill_notes jsonb not null default '{}'::jsonb,
  comment text check (comment is null or char_length(comment) <= 1000),
  submitted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (assignment_id, reviewer_id)
);

create index if not exists idx_return_demo_peer_reviews_reviewer
  on public.return_demo_peer_reviews(reviewer_id);

alter table public.return_demo_peer_reviews enable row level security;

-- Written through the service-role API routes; these cover direct reads.
-- There is deliberately no faculty or admin policy.
drop policy if exists "reviewer reads own peer reviews" on public.return_demo_peer_reviews;
create policy "reviewer reads own peer reviews" on public.return_demo_peer_reviews
  for select using (reviewer_id = auth.uid());

drop policy if exists "student reads submitted peer reviews of own assignment" on public.return_demo_peer_reviews;
create policy "student reads submitted peer reviews of own assignment" on public.return_demo_peer_reviews
  for select using (
    submitted_at is not null
    and exists (
      select 1 from public.scenario_assignments a
      where a.id = return_demo_peer_reviews.assignment_id
        and a.student_id = auth.uid()
    )
  );

drop trigger if exists trg_return_demo_peer_reviews_updated_at on public.return_demo_peer_reviews;
create trigger trg_return_demo_peer_reviews_updated_at
  before update on public.return_demo_peer_reviews
  for each row execute function public.set_updated_at();
