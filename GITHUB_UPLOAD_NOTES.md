# Toonflow Full Project Upload Notes

This folder is a GitHub-ready export of the local Toonflow project.

## Included

- Toonflow source code and web/server files.
- `data/oss` project resources, generated videos, exported videos, images, and assets.
- `data/assets` local assets.
- Sanitized `data/db2.sqlite` with project/storyboard/video history retained.
- Repair review outputs under `repair_outputs`.
- OpenMontage bridge script under `openmontage_bridge`.

## Sanitized

The copied `data/db2.sqlite` has provider configuration disabled and secret-like setting values removed. The original local database was not modified.

## Git LFS

Large/binary files are configured for Git LFS in `.gitattributes`, including:

- video: `*.mp4`, `*.mov`, `*.mkv`, `*.avi`, `*.webm`
- audio: `*.mp3`, `*.wav`, `*.flac`, `*.aac`, `*.m4a`
- images: `*.png`, `*.jpg`, `*.jpeg`, `*.webp`
- archives/database: `*.zip`, `*.7z`, `*.sqlite`

## Push

Create an empty GitHub repository, then run from this folder:

```powershell
git remote add origin <YOUR_GITHUB_REPO_URL>
git push -u origin main
```

If the push fails because of GitHub LFS quota or file size limits, move the large `data/oss/*/export` videos to GitHub Releases or an external storage bucket and keep only links/manifests in the repository.
