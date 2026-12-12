/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package net.thunderbird.thunderbolt.geckohello;

import net.thunderbird.geckoruntime.GeckoTauriActivity;

/** Gecko Hello on Android: the runtime's activity, running libgecko_hello.so. */
public class MainActivity extends GeckoTauriActivity {
  @Override
  protected String rustLibrary() {
    return "gecko_hello";
  }
}
