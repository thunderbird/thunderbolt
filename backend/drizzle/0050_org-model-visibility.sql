-- This Source Code Form is subject to the terms of the Mozilla Public
-- License, v. 2.0. If a copy of the MPL was not distributed with this
-- file, You can obtain one at http://mozilla.org/MPL/2.0/.

ALTER TABLE "org_model" DROP CONSTRAINT "org_model_origin_shape";--> statement-breakpoint
ALTER TABLE "org_model" ADD COLUMN "visibility" text DEFAULT 'members' NOT NULL;--> statement-breakpoint
ALTER TABLE "org_model" ADD COLUMN "max_output_tokens" integer;--> statement-breakpoint
ALTER TABLE "org_model" ADD CONSTRAINT "org_model_visibility" CHECK ("org_model"."visibility" in ('everyone', 'members'));--> statement-breakpoint
ALTER TABLE "org_model" ADD CONSTRAINT "org_model_origin_shape" CHECK (("org_model"."origin" = 'deployment' and "org_model"."catalog_model" is not null) or ("org_model"."origin" = 'admin' and "org_model"."catalog_model" is null and "org_model"."provider_connection_id" is not null and "org_model"."name" is not null and "org_model"."model" is not null));