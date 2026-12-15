/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package net.thunderbird.thunderbolt;

import net.thunderbird.geckoruntime.GeckoTauriActivity;

public class MainActivity extends GeckoTauriActivity {
  @Override
  protected String rustLibrary() {
    return "thunderbolt_lib";
  }
}
