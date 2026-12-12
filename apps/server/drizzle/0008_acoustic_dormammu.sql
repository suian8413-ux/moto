CREATE TABLE "gala_texts" (
	"file_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"extractor" text NOT NULL,
	"text" text NOT NULL,
	"line_count" integer NOT NULL,
	"pages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gala_texts" ADD CONSTRAINT "gala_texts_file_id_gala_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."gala_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_texts" ADD CONSTRAINT "gala_texts_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gala_texts_project_idx" ON "gala_texts" USING btree ("project_id");