SH Sing-box Copy Test 0.3: WebUI / App whitelist / home-LAN profiles

UPGRADE ONLY for existing A_sh_singbox_copy_test and /data/adb/sh_singbox_test.
Disable test and wait for it to stop before installing in KernelSU Manager.
Reboot after install; module remains disabled and no core starts automatically.
The package includes no private configuration, providers or sing-box binary.
Existing test core, node sources and other rules are preserved. Old complete
data is backed up beside the test data directory as .backup.webui.DATE.PID.
Original/Tony modules are never modified by this installer.

Open the module WebUI button:
- Compact two-line app list with local KSU icons, search and selection filters.
- Save selected package names to config/include-packages.json, or separately
  defaults/config/include-packages.json. Unavailable selected apps are retained.
- Home/LAN settings: global and per-route switches, IPv4 CIDRs, outbound/group,
  optional direct-on-Wi-Fi SSIDs. User and default settings are independent.
- Example: 192.168.68.0/24 -> home-lan; on home SSID -> direct.
- Example: 10.0.0.0/24 -> cahome; empty SSIDs -> always use cahome.
- Saves back up old settings, check revisions and replace files atomically.
  Saving does not restart the core; restart in Overview to rebuild/apply afterward.

The upgrade migrates exact legacy home routes and the old empty Wi-Fi condition
from both templates into home-network.json v2 profiles, preserving active
behavior. Home rules are generated only in candidate/runtime, never written
back into route.json on save/build. Other custom/private rules remain active.
Turning home off removes generated special routes; it does not block LAN.
Empty App whitelist disables local eBPF interception, not shared interception.
No KSU root authorization is changed. Ordinary browsers lack the root bridge.
No Tony Wi-Fi core-pause feature or Tony fallback policy is added here.

Before starting, stop other proxies. If another sing-box is still
running, Copy Test refuses to start and never kills that process. Overview shows
elapsed time through confirmed core startup. It starts with the existing rule
cache and repairs rules only after rule-set initialization errors. Enabling or
booting alone does not start the test core. Device WebView/icon display and
real home/remote-LAN connectivity still require on-device testing.
