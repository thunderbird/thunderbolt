-- This Source Code Form is subject to the terms of the Mozilla Public
-- License, v. 2.0. If a copy of the MPL was not distributed with this
-- file, You can obtain one at http://mozilla.org/MPL/2.0/.

CREATE TABLE "org_member_quota" (
	"membership_id" text PRIMARY KEY NOT NULL,
	"five_hour_from" timestamp with time zone,
	"seven_day_from" timestamp with time zone,
	"month_from" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "org_usage_quota" (
	"org_id" text PRIMARY KEY NOT NULL,
	"anonymous_five_hour_cents" bigint,
	"anonymous_seven_day_cents" bigint,
	"registered_five_hour_cents" bigint,
	"registered_seven_day_cents" bigint,
	"five_hour_from" timestamp with time zone,
	"seven_day_from" timestamp with time zone,
	"month_from" timestamp with time zone,
	CONSTRAINT "org_usage_quota_anonymous_five_hour_range" CHECK ("org_usage_quota"."anonymous_five_hour_cents" between 1 and 9007199254740991),
	CONSTRAINT "org_usage_quota_anonymous_seven_day_range" CHECK ("org_usage_quota"."anonymous_seven_day_cents" between 1 and 9007199254740991),
	CONSTRAINT "org_usage_quota_registered_five_hour_range" CHECK ("org_usage_quota"."registered_five_hour_cents" between 1 and 9007199254740991),
	CONSTRAINT "org_usage_quota_registered_seven_day_range" CHECK ("org_usage_quota"."registered_seven_day_cents" between 1 and 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "org_usage_request" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"membership_id" text NOT NULL,
	"window" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	"resolution" text,
	"raised_to_cents" bigint,
	CONSTRAINT "org_usage_request_window" CHECK ("org_usage_request"."window" in ('5h', '7d', 'month')),
	CONSTRAINT "org_usage_request_resolution" CHECK (("org_usage_request"."resolved_at" is null and "org_usage_request"."resolution" is null and "org_usage_request"."resolved_by" is null and "org_usage_request"."raised_to_cents" is null) or ("org_usage_request"."resolved_at" is not null and "org_usage_request"."resolution" is not null and ("org_usage_request"."raised_to_cents" is not null) = ("org_usage_request"."resolution" = 'raise'))),
	CONSTRAINT "org_usage_request_resolution_values" CHECK ("org_usage_request"."resolution" in ('raise', 'reset', 'dismiss')),
	CONSTRAINT "org_usage_request_raised_range" CHECK ("org_usage_request"."raised_to_cents" between 1 and 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "org_member_quota" ADD CONSTRAINT "org_member_quota_membership_id_org_membership_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_membership"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_usage_quota" ADD CONSTRAINT "org_usage_quota_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_usage_request" ADD CONSTRAINT "org_usage_request_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_usage_request" ADD CONSTRAINT "org_usage_request_membership_id_org_membership_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_membership"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_usage_request" ADD CONSTRAINT "org_usage_request_resolved_by_user_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "org_usage_request_one_pending" ON "org_usage_request" USING btree ("org_id","membership_id") WHERE "org_usage_request"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "org_usage_request_pending_idx" ON "org_usage_request" USING btree ("org_id","created_at","id") WHERE "org_usage_request"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "org_usage_request_membership_idx" ON "org_usage_request" USING btree ("membership_id");