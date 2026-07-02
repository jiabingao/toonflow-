# 恋综 EP01-EP10 全片审查与拼接记录

- Run ID: `final-audit-20260701-0953`
- Project ID: `1782784147643`
- 代码备份提交: `dd0e8f1 ops: add final video audit and stitch tool`
- 操作前本地 checkpoint: `checkpoint/before-final-stitch-audit-20260701-0948`
- 审查工具 checkpoint: `checkpoint/final-stitch-audit-tool-20260701-0952`
- GitHub push: 未执行成功；当前仓库未配置 `git remote`

## 输出

- 全片 MP4: `data/oss/1782784147643/export/lianzong_full_EP01-EP10_audited_final-audit-20260701-0953.mp4`
- 审查报告: `data/oss/1782784147643/audit/final-audit-20260701-0953/final-audit.md`
- 审查 JSON: `data/oss/1782784147643/audit/final-audit-20260701-0953/final-audit.json`
- 风险帧联系表: `data/oss/1782784147643/audit/final-audit-20260701-0953/risk-contact-sheet-v2.jpg`

## 结果

- 镜头总数: 134
- 总时长: 1824.3 秒
- 视频规格: H.264, 1280x720
- 音频: AAC stereo
- 阻断问题: 0
- 警告: 5

## 审查机制

1. 逐镜头读取 DB 中当前选中的 `o_videoTrack.videoId`，不使用失败旧视频。
2. 使用 ffmpeg 对每个镜头逐帧扫描黑屏和冻结段。
3. 每个镜头抽取首帧、中帧、尾帧，计算中心区域颜色、直方图和感知 hash。
4. 相邻镜头检测近重复接缝；若命中，自动 trim 下一镜头 0.25 秒后再拼接。
5. 同角色、同场景接缝检测中心颜色突变，用于标记服装/灯光连续性风险。
6. 单镜头重复角色绑定或角色绑定过多，会标记为站位冲突风险。

## 风险复核

- EP03 seam 33 -> 34: 自动标记为颜色跳变；人工复核为景别变化，男主白 T/黑短裤和女方白裙延续，无明显黑白换装。
- EP05 seam 70 -> 71: 自动标记为颜色跳变；人工复核为小院切到监控/数据界面，属于剧情转场。
- EP07 shots 97-99: 自动标记为角色绑定过多；人工复核风险帧未见明显同脸复制或人物站位重叠。

## 备注

产物和审查帧未提交进 git，保留在 `data/oss` 目录。若需要推送 GitHub，请先配置远端：

```powershell
git remote add origin <repo-url>
git push -u origin master --follow-tags
```
