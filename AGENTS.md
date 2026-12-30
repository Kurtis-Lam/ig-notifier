# Instructions for AI assistants working on Instagram DM Notifier

Do these in every change, without being asked:

1. Compare your result with the files you were given and work out what actually changed.
2. Raise the number in `VERSION.txt` (format `x.y.z`): patch for fixes, minor for new features, major for breaking changes.
3. Update `"version"` in `manifest.json` to match `VERSION.txt`.
4. Add a matching `## x.y.z` section at the top of `CHANGELOG.md` with short, user-facing bullet points. It becomes the GitHub release notes.
5. Keep extension permissions and `host_permissions` minimal (`notifications`, `storage`, `tabs`, and `https://www.instagram.com/*`). Never add private Instagram API calls or password handling.
6. Test/verify JSON syntax in `manifest.json` and check that all referenced icons and popup assets exist.
7. Include `VERSION.txt`, `manifest.json`, and `CHANGELOG.md` in the files you return and in the git commits.
