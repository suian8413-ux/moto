CREATE TABLE "contents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"canonical_url" text NOT NULL,
	"title" text NOT NULL,
	"provider" text NOT NULL,
	"source_name" text,
	"external_published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contents_canonical_url_unique" UNIQUE("canonical_url")
);
--> statement-breakpoint
CREATE TABLE "feedback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_action_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"resource_id" uuid,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"decision_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_user_action_id_unique" UNIQUE("user_action_id")
);
--> statement-breakpoint
CREATE TABLE "leads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"evidence_refs" jsonb NOT NULL,
	"yield" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "assessments_task_resource_uq";--> statement-breakpoint
DROP INDEX "snapshots_task_resource_uq";--> statement-breakpoint
ALTER TABLE "assessments" ALTER COLUMN "resource_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "snapshots" ALTER COLUMN "resource_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "action_records" ADD COLUMN "job_id" text;--> statement-breakpoint
ALTER TABLE "action_records" ADD COLUMN "retry_count" integer;--> statement-breakpoint
ALTER TABLE "action_records" ADD COLUMN "lead_id" uuid;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "logical_key" text;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "intent_revision" integer;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "decision_revision" integer;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "why_useful" text;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "novelty" text;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "limitations" text;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "retain" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "assessments" ADD COLUMN "publish" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "resources" ADD COLUMN "content_id" uuid;--> statement-breakpoint
ALTER TABLE "snapshots" ADD COLUMN "content_id" uuid;--> statement-breakpoint
ALTER TABLE "snapshots" ADD COLUMN "fingerprint" text;--> statement-breakpoint
ALTER TABLE "snapshots" ADD COLUMN "metadata" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "decision_revision" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "budget" jsonb DEFAULT '{"search":6,"read":12,"explore":6,"model":24,"seconds":600}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_resources" ADD COLUMN "assessment_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_resources" ADD COLUMN "intent_revision" integer;--> statement-breakpoint
ALTER TABLE "workspace_resources" ADD COLUMN "decision_revision" integer;--> statement-breakpoint
ALTER TABLE "workspace_resources" ADD COLUMN "bookmarked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_resources" ADD COLUMN "hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_resources" ADD COLUMN "read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "decision_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_resource_id_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."resources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "leads_workspace_target_uq" ON "leads" USING btree ("workspace_id","kind","target");--> statement-breakpoint
ALTER TABLE "snapshots" ADD CONSTRAINT "snapshots_content_id_contents_id_fk" FOREIGN KEY ("content_id") REFERENCES "public"."contents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_resources" ADD CONSTRAINT "workspace_resources_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assessments_task_logical_key_uq" ON "assessments" USING btree ("task_id","logical_key");--> statement-breakpoint
CREATE UNIQUE INDEX "snapshots_content_fingerprint_uq" ON "snapshots" USING btree ("content_id","fingerprint");
--> statement-breakpoint
-- Preserve every historical ID and its unknown provenance. Legacy snapshots do not
-- claim a reconstructed acquisition fingerprint; new snapshots use SHA-256.
INSERT INTO contents (id, canonical_url, title, provider, source_name, created_at)
SELECT id, canonical_url, title, 'legacy', source_name, created_at FROM resources;
--> statement-breakpoint
UPDATE resources SET content_id = id;
--> statement-breakpoint
UPDATE snapshots s SET content_id = r.content_id, metadata = '{"legacy":true}'::jsonb
FROM resources r WHERE s.resource_id = r.id;
--> statement-breakpoint
ALTER TABLE resources ADD CONSTRAINT resources_content_id_contents_id_fk FOREIGN KEY (content_id) REFERENCES contents(id);
