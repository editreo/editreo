---
name: activate
description: "Activate an Editreo license key on this computer. Use when the user gives a key starting with ER- or asks to activate Editreo."
argument-hint: "ER-XXXX-XXXX-XXXX-XXXX"
disable-model-invocation: false
---

Setup comes first. If `editreo` fails because Node.js is missing (for example `node: command not found` or `env: node: No such file or directory`), do the /editreo:setup steps first (install Node.js and the missing video tools), then come back here.

Run `editreo activate $ARGUMENTS` with the Bash tool and report the result in one or two lines.
If no key was given, ask the user for the key from their Editreo welcome email.
If it fails with "device limit reached", tell the user to email support to reset devices.
