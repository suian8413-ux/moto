-- 0002 already installs this FK while backfilling historical identities.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'resources_content_id_contents_id_fk') THEN
    ALTER TABLE resources ADD CONSTRAINT resources_content_id_contents_id_fk FOREIGN KEY (content_id) REFERENCES contents(id);
  END IF;
END $$;
