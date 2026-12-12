CREATE TABLE "gala_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"operation" text NOT NULL,
	"status" text NOT NULL,
	"input_summary" jsonb,
	"result_summary" jsonb,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "gala_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"file_id" uuid NOT NULL,
	"symbol_id" uuid,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"text" text NOT NULL,
	"tokens" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gala_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"unit_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gala_docs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"level" integer NOT NULL,
	"title" text NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gala_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"rel_path" text NOT NULL,
	"role" text NOT NULL,
	"language" text NOT NULL,
	"bytes" integer NOT NULL,
	"lines" integer NOT NULL,
	"sha256" text NOT NULL,
	"mtime_ms" bigint NOT NULL,
	"analysis_level" text NOT NULL,
	"parse_error" text
);
--> statement-breakpoint
CREATE TABLE "gala_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"from_file_id" uuid NOT NULL,
	"specifier" text NOT NULL,
	"to_file_id" uuid,
	"external" text,
	"resolved" boolean DEFAULT false NOT NULL,
	"confidence" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gala_lessons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"unit_id" uuid NOT NULL,
	"body" text NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" jsonb,
	"degraded_from" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gala_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tool_calls" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gala_projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"root_path" text NOT NULL,
	"status" text DEFAULT 'importing' NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"profile" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gala_projects_root_path_unique" UNIQUE("root_path")
);
--> statement-breakpoint
CREATE TABLE "gala_symbols" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"exported" boolean DEFAULT false NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"signature" text NOT NULL,
	"doc_summary" text,
	"parent" text
);
--> statement-breakpoint
CREATE TABLE "gala_units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"order" integer NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"learning_goals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"depends_on" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" text DEFAULT 'deterministic' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gala_actions" ADD CONSTRAINT "gala_actions_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_chunks" ADD CONSTRAINT "gala_chunks_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_chunks" ADD CONSTRAINT "gala_chunks_file_id_gala_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."gala_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_chunks" ADD CONSTRAINT "gala_chunks_symbol_id_gala_symbols_id_fk" FOREIGN KEY ("symbol_id") REFERENCES "public"."gala_symbols"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_conversations" ADD CONSTRAINT "gala_conversations_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_conversations" ADD CONSTRAINT "gala_conversations_unit_id_gala_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."gala_units"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_docs" ADD CONSTRAINT "gala_docs_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_docs" ADD CONSTRAINT "gala_docs_file_id_gala_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."gala_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_files" ADD CONSTRAINT "gala_files_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_imports" ADD CONSTRAINT "gala_imports_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_imports" ADD CONSTRAINT "gala_imports_from_file_id_gala_files_id_fk" FOREIGN KEY ("from_file_id") REFERENCES "public"."gala_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_imports" ADD CONSTRAINT "gala_imports_to_file_id_gala_files_id_fk" FOREIGN KEY ("to_file_id") REFERENCES "public"."gala_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_lessons" ADD CONSTRAINT "gala_lessons_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_lessons" ADD CONSTRAINT "gala_lessons_unit_id_gala_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."gala_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_messages" ADD CONSTRAINT "gala_messages_conversation_id_gala_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."gala_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_symbols" ADD CONSTRAINT "gala_symbols_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_symbols" ADD CONSTRAINT "gala_symbols_file_id_gala_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."gala_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gala_units" ADD CONSTRAINT "gala_units_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gala_actions_project_started_idx" ON "gala_actions" USING btree ("project_id","started_at");--> statement-breakpoint
CREATE INDEX "gala_chunks_project_kind_idx" ON "gala_chunks" USING btree ("project_id","kind");--> statement-breakpoint
CREATE INDEX "gala_chunks_file_idx" ON "gala_chunks" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "gala_chunks_tokens_gin" ON "gala_chunks" USING gin ("tokens");--> statement-breakpoint
CREATE INDEX "gala_docs_project_idx" ON "gala_docs" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "gala_docs_file_idx" ON "gala_docs" USING btree ("file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gala_files_project_path_uq" ON "gala_files" USING btree ("project_id","rel_path");--> statement-breakpoint
CREATE INDEX "gala_files_project_role_idx" ON "gala_files" USING btree ("project_id","role");--> statement-breakpoint
CREATE INDEX "gala_imports_project_idx" ON "gala_imports" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "gala_imports_from_idx" ON "gala_imports" USING btree ("from_file_id");--> statement-breakpoint
CREATE INDEX "gala_imports_to_idx" ON "gala_imports" USING btree ("to_file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gala_lessons_unit_uq" ON "gala_lessons" USING btree ("unit_id");--> statement-breakpoint
CREATE INDEX "gala_messages_conversation_idx" ON "gala_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "gala_symbols_project_name_idx" ON "gala_symbols" USING btree ("project_id","name");--> statement-breakpoint
CREATE INDEX "gala_symbols_file_idx" ON "gala_symbols" USING btree ("file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gala_units_project_order_uq" ON "gala_units" USING btree ("project_id","order");