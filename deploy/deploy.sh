#!/usr/bin/env bash
# Package web/ and ship it to the VPS (SNI-router box). Usage: bash deploy/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/../web"
node build.mjs
tar -czf /tmp/vaultice.tgz server.mjs engine.mjs proof.mjs agent.mjs lib owner public package.json package-lock.json node_modules
scp -q -i ~/.ssh/peppy_vps /tmp/vaultice.tgz ../deploy/remote-sni.sh root@203.194.113.116:/tmp/
ssh -i ~/.ssh/peppy_vps root@203.194.113.116 'bash /tmp/remote-sni.sh'
