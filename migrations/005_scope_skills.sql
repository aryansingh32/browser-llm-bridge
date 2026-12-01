ALTER TABLE bridge_skills
  ADD COLUMN scope_hash text NOT NULL DEFAULT '';

ALTER TABLE bridge_skills DROP CONSTRAINT bridge_skills_pkey;
ALTER TABLE bridge_skills ADD PRIMARY KEY (scope_hash, id);
