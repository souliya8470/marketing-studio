# Edge functions

The deployed copy in Supabase is the source of truth. Files here are snapshots kept for history and for new chats.

| Function | Snapshot here | Deployed version |
|---|---|---|
| ads-test-auto | `ads-test-auto/index.ts` | v9 (manual_go: owner-pressed launch bypasses auto_launch/window; v8 promo price overrides list price) |
| ads-manager-api | `ads-manager-api/index.ts` | v2 (2026-11-26; detail + edit + preview for the 📑 Ads Manager page; real page name/avatar, big picture, FB preview iframe; MS guard; verify_jwt false) |
| editor-api | `editor-api/index.ts` | v2 (2026-12-10; Sykhai Editor login: Marketing Studio session token (x-ms-token or JSON body `token`) -> actions me/config/admin_get/admin_set_access/admin_set_config; tables editor_access + editor_config; verify_jwt false) |
| cf-pay | `cf-pay/index.ts` | v1 (2026-12-06; public pay page backend for pay.html, verify_jwt false) |
| launch-ad | not exported yet | v30 |
| ads-template-inspect | not exported yet | v1 |
| ads-research | not exported yet | v1 |
| ads-playbook | not exported yet | v7 |

To fetch one that is not exported: `get_edge_function` (project `swrijpkkufarddsyqhrh`, slug = function name).
After every deploy, copy the deployed source here and update this table.
