# 恋综全片自动审查与拼接报告

- Run ID: `final-audit-20260701-0953`
- Project ID: `1782784147643`
- Output: `C:\Users\16436\Documents\Codex\2026-06-29\steam-github-ai-2\work\Toonflow-app\data\oss\1782784147643\export\lianzong_full_EP01-EP10_audited_final-audit-20260701-0953.mp4`
- Shots: `134`
- Duration: `1824.3s`
- Video: `1280x720 23.82fps h264`
- Audio: `aac`
- Blockers: `0`
- Warnings: `5`

## 自动审查规则

1. ffmpeg 逐帧扫描黑屏与冻结段。
2. 每个镜头抽取首帧/中帧/尾帧，计算中心区域颜色、直方图与感知 hash。
3. 相邻镜头检测近重复接缝；命中时自动 trim 下一镜头 0.25 秒。
4. 同角色 + 同场景接缝检测中心颜色突变，标记服装/灯光连续性风险。
5. 检测单镜头重复角色绑定和过多人设绑定，标记站位冲突风险。

## Issues

| 严重度 | 代码 | 镜头 | 下一镜头 | 剧集 | 说明 |
|---|---|---:|---:|---:|---|
| warning | crowded_role_binding | 97 |  | 7 | Many role references may cause standing-position conflict |
| warning | crowded_role_binding | 98 |  | 7 | Many role references may cause standing-position conflict |
| warning | crowded_role_binding | 99 |  | 7 | Many role references may cause standing-position conflict |
| warning | wardrobe_or_lighting_jump_risk | 33 | 34 | 3 | Same role and scene have a large seam color jump; review clothing/lighting continuity |
| warning | wardrobe_or_lighting_jump_risk | 70 | 71 | 5 | Same role and scene have a large seam color jump; review clothing/lighting continuity |

## 每集镜头数

| 剧集 | 镜头 |
|---:|---:|
| EP01 | 11 |
| EP02 | 17 |
| EP03 | 18 |
| EP04 | 9 |
| EP05 | 16 |
| EP06 | 14 |
| EP07 | 14 |
| EP08 | 15 |
| EP09 | 10 |
| EP10 | 10 |
