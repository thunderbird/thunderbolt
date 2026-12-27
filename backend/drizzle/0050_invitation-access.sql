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
ALTER TABLE "invitation" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "joined_user_id" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "joined_via" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "joined_connection_id" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "held_reason" text;--> statement-breakpoint
ALTER TABLE "invitation_local_group" ADD CONSTRAINT "invitation_local_group_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation_local_group" ADD CONSTRAINT "invitation_local_group_invitation_id_invitation_id_fk" FOREIGN KEY ("invitation_id") REFERENCES "public"."invitation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation_local_group" ADD CONSTRAINT "invitation_local_group_local_group_id_local_group_id_fk" FOREIGN KEY ("local_group_id") REFERENCES "public"."local_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invitation_local_group_local_group_id_idx" ON "invitation_local_group" USING btree ("local_group_id");--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_joined_user_id_user_id_fk" FOREIGN KEY ("joined_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_joined_connection_id_identity_connection_id_fk" FOREIGN KEY ("joined_connection_id") REFERENCES "public"."identity_connection"("id") ON DELETE set null ON UPDATE no action;