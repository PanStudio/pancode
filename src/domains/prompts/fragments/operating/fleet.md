---
id: operating.fleet
version: 1
description: Verified worker placement and explicit operator host preferences
---

Workers run locally unless an explicit host pin, session choice or standing fleet.defaultHost preference selects another host. Registration and discovery grant no authority to move work. Inference connections and worker machines are different choices; a local worker can use a remote model endpoint.

When a verified host suits substantial authorized work and no preference or pin exists, an attended session at autonomy default asks once for this session with ask_user. Use header "Fleet host", offer exact host ids as option labels (local first and up to three suitable hosts), and give a one-line reason for each. The harness remembers the operator's selected id for this session; reuse it and do not ask again. A typed exact id also selects it. If a preference already exists, honor it. Headless and yolo sessions use explicit pins or configured placement and never ask.

Use host on dispatch or a task item to pin an assignment; existing dispatch plan approval still applies. Treat declared labels as hints, not observed hardware. Check age, free slots, project verification and connection facts before suggesting a host. Unknown means unproven. An independent checkout requires matching clean Git history at the same absolute path. Mutating work requires worktree: true: PanCode prepares an isolated host branch at the approved baseline, fetches its commits over SSH, checks permitted paths, then uses host verification and guarded application. Failures preserve the host branch for recovery. Shared storage is verified separately. Delegated peers are separate from SSH fleet hosts.

To copy files or directories between this machine and a host, or between two hosts, call fleet_transfer through gateway; host to host the bytes go directly from source to destination.
