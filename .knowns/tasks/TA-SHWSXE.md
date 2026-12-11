---
id: TA-SHWSXE
title: 'Shelf & drag reliability — ItemStore an toan, drag perf, CF_HDROP koffi'
status: in-review
priority: medium
labels:
  - shelf,reliability,upstream
createdAt: '2026-12-11T01:49:37.430Z'
updatedAt: '2026-12-11T02:56:44.880Z'
timeSpent: 0
---
# Shelf & drag reliability — ItemStore an toan, drag perf, CF_HDROP koffi

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Port Edge-Drop 9188651 (khong mat lich su khi loi doc), cb350be (ghost drag perf, prestage dung yen 150ms), 636f776 (CF_HDROP qua koffi, fallback PowerShell). Nguon: SLP inbox scout-upstream-findings.md A3/A6/Goi 2 (tru drop-zone da thuoc task PA2). Lam sau khi PA2 duoc nghiem thu.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 ItemStore: loi doc -> indexUnreadable chan persist, retry EBUSY/EPERM/EACCES, backupUnreadable khong nuot loi, merge lai .unreadable.*.bak khi khoi dong
- [x] #2 Resvg loadSystemFonts:false, cache ghost text/link, prestage chi khi con tro dung yen >=150ms va khong luc panel chuyen dong
- [x] #3 CF_HDROP doc qua koffi trong platform/win32, PowerShell fallback, ten file Unicode dung; macOS/Linux khong doi hanh vi
- [x] #4 Test mo phong fs cho ItemStore safety; typecheck/test/build xanh
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. ItemStore safety: readFileRetrying (EBUSY/EPERM/EACCES), indexUnreadable chan persist, backupUnreadable khong nuot loi (byte-verified), merge .unreadable.*.bak/.corrupted khi khoi dong, indexEncrypted guard
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Worktree feat/shelf-reliability @ e939f76, base xanh (typecheck+481 test)

Candidate 7cb72ef tren feat/shelf-reliability: typecheck+507 test+build xanh trong worktree. CF_HDROP da unit-test qua fake bindings (Windows runtime chua chay that). Merge bak: union+dedup thay cho newest-mtime-wins (khong mat item); da ghi chu trong code+report.
<!-- SECTION:NOTES:END -->

