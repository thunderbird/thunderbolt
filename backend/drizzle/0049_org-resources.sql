-- This Source Code Form is subject to the terms of the Mozilla Public
-- License, v. 2.0. If a copy of the MPL was not distributed with this
-- file, You can obtain one at http://mozilla.org/MPL/2.0/.

CREATE TABLE "invitation_local_group" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"invitation_id" text NOT NULL,
	"local_group_id" text NOT NULL,
	CONSTRAINT "invitation_local_group_unique" UNIQUE("invitation_id","local_group_id")
);
--> statement-breakpoint
CREATE TABLE "org_agent" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"icon" text,
	"url" text,
	"category" text DEFAULT 'sealed' NOT NULL,
	"capabilities" jsonb,
	"capabilities_probed_at" timestamp,
	"provider_connection_id" text,
	"origin" text DEFAULT 'admin' NOT NULL,
	"deployment_key" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	CONSTRAINT "org_agent_category" CHECK ("org_agent"."category" in ('sealed', 'extensible')),
	CONSTRAINT "org_agent_endpoint" CHECK ("org_agent"."url" is not null or "org_agent"."provider_connection_id" is not null),
	CONSTRAINT "org_agent_origin_shape" CHECK ("org_agent"."origin" in ('admin', 'deployment') and ("org_agent"."origin" = 'deployment') = ("org_agent"."deployment_key" is not null))
);
--> statement-breakpoint
CREATE TABLE "org_mcp_server" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"type" text DEFAULT 'http' NOT NULL,
	"url" text NOT NULL,
	"secret_id" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	CONSTRAINT "org_mcp_server_secret_id_unique" UNIQUE("secret_id"),
	CONSTRAINT "org_mcp_server_type" CHECK ("org_mcp_server"."type" in ('http', 'sse'))
);
--> statement-breakpoint
CREATE TABLE "org_model" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"provider_connection_id" text,
	"origin" text DEFAULT 'admin' NOT NULL,
	"catalog_model" text,
	"name" text,
	"model" text,
	"vendor" text,
	"description" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"tool_usage" boolean DEFAULT true NOT NULL,
	"is_confidential" boolean DEFAULT false NOT NULL,
	"start_with_reasoning" boolean DEFAULT false NOT NULL,
	"reasoning_effort" text,
	"supports_parallel_tool_calls" boolean DEFAULT true NOT NULL,
	"context_window" integer,
	"image_support" text,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	CONSTRAINT "org_model_origin_shape" CHECK (("org_model"."origin" = 'deployment' and "org_model"."catalog_model" is not null and "org_model"."name" is null) or ("org_model"."origin" = 'admin' and "org_model"."catalog_model" is null and "org_model"."provider_connection_id" is not null and "org_model"."name" is not null and "org_model"."model" is not null))
);
--> statement-breakpoint
CREATE TABLE "org_policy" (
	"org_id" text NOT NULL,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"updated_by" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "org_policy_pk" PRIMARY KEY("org_id","key")
);
--> statement-breakpoint
CREATE TABLE "org_provider_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_id" text,
	"origin" text DEFAULT 'admin' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	CONSTRAINT "org_provider_connection_secret_id_unique" UNIQUE("secret_id"),
	CONSTRAINT "org_provider_connection_provider" CHECK ("org_provider_connection"."provider" in ('openai', 'anthropic', 'openrouter', 'fireworks', 'custom', 'tinfoil', 'exa', 'haystack')),
	CONSTRAINT "org_provider_connection_origin" CHECK ("org_provider_connection"."origin" in ('admin', 'deployment'))
);
--> statement-breakpoint
CREATE TABLE "org_resource_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"local_group_id" text,
	"identity_connection_id" text,
	"scim_group_id" text,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "org_resource_grant_local_unique" UNIQUE("org_id","resource_type","resource_id","local_group_id"),
	CONSTRAINT "org_resource_grant_scim_unique" UNIQUE("org_id","resource_type","resource_id","identity_connection_id","scim_group_id"),
	CONSTRAINT "org_resource_grant_resource_type" CHECK ("org_resource_grant"."resource_type" in ('agent')),
	CONSTRAINT "org_resource_grant_one_target" CHECK (("org_resource_grant"."local_group_id" is not null and "org_resource_grant"."identity_connection_id" is null and "org_resource_grant"."scim_group_id" is null) or ("org_resource_grant"."local_group_id" is null and "org_resource_grant"."identity_connection_id" is not null and "org_resource_grant"."scim_group_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "org_secret" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"value" text NOT NULL,
	"last4" text NOT NULL,
	"bound_url" text NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "org_secret_last4_length" CHECK (length("org_secret"."last4") = 4)
);
--> statement-breakpoint
CREATE TABLE "org_skill" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"label" text,
	"description" text,
	"instruction" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "joined_user_id" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "joined_via" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "joined_connection_id" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "held_reason" text;--> statement-breakpoint
ALTER TABLE "invitation_local_group" ADD CONSTRAINT "invitation_local_group_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation_local_group" ADD CONSTRAINT "invitation_local_group_invitation_id_invitation_id_fk" FOREIGN KEY ("invitation_id") REFERENCES "public"."invitation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation_local_group" ADD CONSTRAINT "invitation_local_group_local_group_id_local_group_id_fk" FOREIGN KEY ("local_group_id") REFERENCES "public"."local_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_agent" ADD CONSTRAINT "org_agent_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_agent" ADD CONSTRAINT "org_agent_provider_connection_id_org_provider_connection_id_fk" FOREIGN KEY ("provider_connection_id") REFERENCES "public"."org_provider_connection"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_agent" ADD CONSTRAINT "org_agent_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_mcp_server" ADD CONSTRAINT "org_mcp_server_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_mcp_server" ADD CONSTRAINT "org_mcp_server_secret_id_org_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."org_secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_mcp_server" ADD CONSTRAINT "org_mcp_server_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_model" ADD CONSTRAINT "org_model_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_model" ADD CONSTRAINT "org_model_provider_connection_id_org_provider_connection_id_fk" FOREIGN KEY ("provider_connection_id") REFERENCES "public"."org_provider_connection"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_model" ADD CONSTRAINT "org_model_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_policy" ADD CONSTRAINT "org_policy_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_policy" ADD CONSTRAINT "org_policy_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_provider_connection" ADD CONSTRAINT "org_provider_connection_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_provider_connection" ADD CONSTRAINT "org_provider_connection_secret_id_org_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."org_secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_provider_connection" ADD CONSTRAINT "org_provider_connection_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_resource_grant" ADD CONSTRAINT "org_resource_grant_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_resource_grant" ADD CONSTRAINT "org_resource_grant_local_group_id_local_group_id_fk" FOREIGN KEY ("local_group_id") REFERENCES "public"."local_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_resource_grant" ADD CONSTRAINT "org_resource_grant_identity_connection_id_identity_connection_id_fk" FOREIGN KEY ("identity_connection_id") REFERENCES "public"."identity_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_resource_grant" ADD CONSTRAINT "org_resource_grant_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_secret" ADD CONSTRAINT "org_secret_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_secret" ADD CONSTRAINT "org_secret_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill" ADD CONSTRAINT "org_skill_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill" ADD CONSTRAINT "org_skill_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invitation_local_group_local_group_id_idx" ON "invitation_local_group" USING btree ("local_group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "org_agent_deployment_key_uidx" ON "org_agent" USING btree ("org_id","deployment_key") WHERE "org_agent"."deployment_key" is not null;--> statement-breakpoint
CREATE INDEX "org_mcp_server_org_id_idx" ON "org_mcp_server" USING btree ("org_id") WHERE "org_mcp_server"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "org_model_catalog_model_uidx" ON "org_model" USING btree ("org_id","catalog_model") WHERE "org_model"."catalog_model" is not null;--> statement-breakpoint
CREATE INDEX "org_model_org_id_idx" ON "org_model" USING btree ("org_id") WHERE "org_model"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "org_provider_connection_org_id_idx" ON "org_provider_connection" USING btree ("org_id") WHERE "org_provider_connection"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "org_provider_connection_deployment_uidx" ON "org_provider_connection" USING btree ("org_id","provider") WHERE "org_provider_connection"."origin" = 'deployment';--> statement-breakpoint
CREATE INDEX "org_resource_grant_resource_idx" ON "org_resource_grant" USING btree ("org_id","resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "org_resource_grant_local_group_idx" ON "org_resource_grant" USING btree ("local_group_id");--> statement-breakpoint
CREATE INDEX "org_resource_grant_scim_group_idx" ON "org_resource_grant" USING btree ("identity_connection_id","scim_group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "org_skill_org_id_name_uidx" ON "org_skill" USING btree ("org_id","name") WHERE "org_skill"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_joined_user_id_user_id_fk" FOREIGN KEY ("joined_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_joined_connection_id_identity_connection_id_fk" FOREIGN KEY ("joined_connection_id") REFERENCES "public"."identity_connection"("id") ON DELETE set null ON UPDATE no action;