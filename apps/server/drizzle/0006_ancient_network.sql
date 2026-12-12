ALTER TABLE "tasks" ADD COLUMN "queue_name" text;--> statement-breakpoint
CREATE INDEX "action_records_task_operation_started_idx" ON "action_records" USING btree ("task_id","operation","started_at");--> statement-breakpoint
CREATE INDEX "action_records_task_status_idx" ON "action_records" USING btree ("task_id","status");--> statement-breakpoint
CREATE INDEX "assessments_workspace_created_idx" ON "assessments" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "feedback_workspace_kind_intent_idx" ON "feedback" USING btree ("workspace_id","kind","intent_revision");--> statement-breakpoint
CREATE INDEX "leads_workspace_status_updated_idx" ON "leads" USING btree ("workspace_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "snapshots_task_idx" ON "snapshots" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "snapshots_content_idx" ON "snapshots" USING btree ("content_id");--> statement-breakpoint
CREATE INDEX "tasks_workspace_kind_state_created_idx" ON "tasks" USING btree ("workspace_id","kind","state","created_at");--> statement-breakpoint
CREATE INDEX "tasks_kind_state_queue_idx" ON "tasks" USING btree ("kind","state","queue_name");