---
name: office-library
description: Save a new Office Library file or atomically update an existing document while keeping its Library link.
---

# Office Library

1. Use `office_tasks.library_access` with your own `actorId` and the requested Company or department scope. List entries and identify the file by its entry ID. Download that entry to a temporary file and edit the copy.
2. Get a fresh `replace` grant for the same entry ID. Send the finished file to the returned URL using its method and headers, with `Content-Type: application/octet-stream` and the raw file bytes. Use `upload` for a genuinely new file.
3. Read back the same entry and verify its content before reporting success. If the write outcome is unclear, read back before retrying. Keep grant headers out of reports.

Replacement publishes the complete file atomically. A later replacement can overwrite an intervening edit. If you detect an intervening change, re-read and reconcile it before writing.
