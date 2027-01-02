-- This Source Code Form is subject to the terms of the Mozilla Public
-- License, v. 2.0. If a copy of the MPL was not distributed with this
-- file, You can obtain one at http://mozilla.org/MPL/2.0/.

CREATE TABLE "org_usage_limit" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"membership_id" text,
	"local_group_id" text,
	"identity_connection_id" text,
	"scim_group_id" text,
	"monthly_limit_cents" integer NOT NULL,
	"updated_by" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "org_usage_limit_member_unique" UNIQUE("org_id","membership_id"),
	CONSTRAINT "org_usage_limit_local_unique" UNIQUE("org_id","local_group_id"),
	CONSTRAINT "org_usage_limit_scim_unique" UNIQUE("org_id","identity_connection_id","scim_group_id"),
	CONSTRAINT "org_usage_limit_one_target" CHECK (("org_usage_limit"."membership_id" is not null and "org_usage_limit"."local_group_id" is null and "org_usage_limit"."identity_connection_id" is null and "org_usage_limit"."scim_group_id" is null) or ("org_usage_limit"."membership_id" is null and "org_usage_limit"."local_group_id" is not null and "org_usage_limit"."identity_connection_id" is null and "org_usage_limit"."scim_group_id" is null) or ("org_usage_limit"."membership_id" is null and "org_usage_limit"."local_group_id" is null and "org_usage_limit"."identity_connection_id" is not null and "org_usage_limit"."scim_group_id" is not null)),
	CONSTRAINT "org_usage_limit_cents_range" CHECK ("org_usage_limit"."monthly_limit_cents" between 1 and 100000000)
);
--> statement-breakpoint
ALTER TABLE "org_usage_limit" ADD CONSTRAINT "org_usage_limit_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_usage_limit" ADD CONSTRAINT "org_usage_limit_membership_id_org_membership_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_membership"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_usage_limit" ADD CONSTRAINT "org_usage_limit_local_group_id_local_group_id_fk" FOREIGN KEY ("local_group_id") REFERENCES "public"."local_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_usage_limit" ADD CONSTRAINT "org_usage_limit_identity_connection_id_identity_connection_id_fk" FOREIGN KEY ("identity_connection_id") REFERENCES "public"."identity_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_usage_limit" ADD CONSTRAINT "org_usage_limit_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;