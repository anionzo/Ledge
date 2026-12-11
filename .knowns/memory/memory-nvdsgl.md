---
id: nvdsgl
title: Doi chieu upstream Edge-Drop/agent-notch theo tung provider-bug, khong theo tinh nang
layer: project
category: pattern
status: proposed
tags:
  - upstream
createdAt: '2026-12-11T02:06:01.658Z'
updatedAt: '2026-12-11T02:06:01.658Z'
---

Ledge da port clipboard async (formats/clip.ts) va Credential Manager (platform/win32/secrets.ts). Khi doi chieu upstream, soi tung commit sua loi provider/store (vd 429 throttle 8d2b234/b7a09c7, ItemStore 9188651) thay vi chep tinh nang; motion upstream (framer-motion) khong port - dung Design & Motion Playbook PA2. Ban do day du: SLP inbox scout-upstream-findings.md (2026-12-11).
