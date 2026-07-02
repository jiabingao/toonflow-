# Toonflow Full Project Upload Notes

This folder is a GitHub-ready export of the local Toonflow project.

## Included

- Toonflow source code and web/server files.
- `data/oss` project non-video resources, images, review frames, and assets.
- `data/assets` local assets.
- Sanitized `data/db2.sqlite` with project/storyboard/video history retained.
- Repair review outputs under `repair_outputs`.
- OpenMontage bridge script under `openmontage_bridge`.

## Video Assets

Videos and audio are intentionally not tracked on `main`.
They were uploaded separately as GitHub Release assets:

- Release: <https://github.com/jiabingao/toonflow-/releases/tag/video-assets-20260702>
- Manifest: `toonflow-video-release-manifest.json`
- Total video files: 577
- Total video size: 3.92 GB

The release contains four `.tar` packages plus one renamed standalone `.mp4`.
Use the manifest to verify SHA256 checksums and map the renamed non-ASCII video asset back to its original path.

## Sanitized

The copied `data/db2.sqlite` has provider configuration disabled and secret-like setting values removed. The original local database was not modified.

## Git LFS

Large/binary files are configured for Git LFS in `.gitattributes`, including:

- images: `*.png`, `*.jpg`, `*.jpeg`, `*.webp`
- archives/database: `*.zip`, `*.7z`, `*.sqlite`

Video/audio extensions are also listed in `.gitignore` so the first code/resource push does not spend Git LFS quota on generated videos.

## Push

Create an empty GitHub repository, then run from this folder:

```powershell
git remote add origin <YOUR_GITHUB_REPO_URL>
git push -u origin main
```

Video assets are already split out to GitHub Releases to avoid normal Git file limits and Git LFS quota pressure.
