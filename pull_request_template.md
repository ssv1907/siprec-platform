## Type of Change
- [ ] Feature / New integration (e.g., Node-RED, Home Assistant)
- [ ] Bug fix
- [ ] Configuration (FreeSWITCH, proxy, SIP/RTP, services)
- [ ] Database migration (PostgreSQL)
- [ ] Script / Automation
- [ ] Documentation

## Summary
<!-- Briefly describe the changes, root cause, and expected impact in 1–2 sentences -->

## Affected Components
- [ ] FreeSWITCH / Telephony / SIP / RTP / BLF
- [ ] PostgreSQL (migrations, schemas, indexes)
- [ ] Node-RED / Node.js / Scripts / Processing logic
- [ ] Home Assistant / Zigbee2MQTT / Smart home
- [ ] System services / systemd / Autostart
- [ ] Networking / Proxy / NGINX / Firewall
- [ ] Other: 

## Verification Checklist (Review & Testing)
- [ ] Local tests / linter passed (`npm test`, `pytest`, syntax checks)
- [ ] Configuration is valid (`fs_cli -x "reloadxml"`, `nginx -t`, `pg_isready`, etc.)
- [ ] Services start and run without errors (`systemctl status`, `journalctl` logs)
- [ ] End-to-end scenario verified (steps: *action → system response → final state*)
- [ ] For DB migrations: tested on a staging database, rollback SQL script attached

## Rollback Plan
<!-- Steps to revert changes if something goes wrong post-deployment (e.g., git revert, migration rollback, restoring config backup) -->

## Related Issues
- Closes #
- Ticket / Discussion: 

## Important Notes for Reviewers
- **Dependencies & Versions:** 
- **Environment (OS / Staging):** 
- **Risks / Breaking Changes:** 
