---
id: TA-T9QBZR
title: BACKLOG Electron 45 + safeStorage async
status: todo
priority: low
labels:
  - backlog,electron
createdAt: '2026-12-11T01:49:37.828Z'
updatedAt: '2026-12-11T01:49:37.828Z'
timeSpent: 0
---
# BACKLOG Electron 45 + safeStorage async

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
safeStorage sync deprecated o Electron 45, go o 46. Chuyen ItemStore.ts + electron/store/settings.ts sang *Async, len Electron 45.x, kiem NSIS payload. Lam sau task Shelf reliability. Nguon: scout-upstream-findings.md C/Goi 3.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 safeStorage dung API async, du lieu cu giai ma duoc
- [ ] #2 Electron 45.x, typecheck/test/build xanh, smoke app that
<!-- AC:END -->

