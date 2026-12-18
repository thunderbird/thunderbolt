-- This Source Code Form is subject to the terms of the Mozilla Public
-- License, v. 2.0. If a copy of the MPL was not distributed with this
-- file, You can obtain one at http://mozilla.org/MPL/2.0/.

CREATE INDEX "inference_usage_created_at_id_idx" ON "inference_usage" USING btree ("created_at","id");
