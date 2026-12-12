CREATE TABLE "memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"layer" text NOT NULL,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"workspace_id" uuid,
	"project_id" uuid,
	"unit_id" uuid,
	"session_key" text,
	"origin" text NOT NULL,
	"source_type" text NOT NULL,
	"source_id" uuid,
	"conversation_id" uuid,
	"confidence" integer DEFAULT 100 NOT NULL,
	"keywords" text[] DEFAULT '{}' NOT NULL,
	"conflict_key" text,
	"superseded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "memories_layer_scope_check" CHECK ((
        (layer = 'global' and workspace_id is null and project_id is null and session_key is null)
        or (layer = 'workspace' and workspace_id is not null and project_id is null and session_key is null)
        or (layer = 'learning' and project_id is not null)
        or (layer = 'session' and session_key is not null and expires_at is not null)
      ))
);
--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_project_id_gala_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."gala_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_unit_id_gala_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."gala_units"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memories_layer_status_idx" ON "memories" USING btree ("layer","status");--> statement-breakpoint
CREATE INDEX "memories_workspace_layer_idx" ON "memories" USING btree ("workspace_id","layer","status");--> statement-breakpoint
CREATE INDEX "memories_project_layer_idx" ON "memories" USING btree ("project_id","layer","status");--> statement-breakpoint
CREATE INDEX "memories_session_idx" ON "memories" USING btree ("session_key","status");--> statement-breakpoint
CREATE INDEX "memories_keywords_gin" ON "memories" USING gin ("keywords");--> statement-breakpoint
CREATE INDEX "memories_superseded_idx" ON "memories" USING btree ("superseded_by");