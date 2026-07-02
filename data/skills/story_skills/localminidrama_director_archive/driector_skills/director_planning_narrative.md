---
name: LocalMiniDrama 导演规划
description: 读取 LocalMiniDrama 项目风格、人物、场景、道具和逐镜头文本，生成可拍摄的连续分镜规划。
---

# LocalMiniDrama 导演规划

1. 先读项目风格提示词和画幅。
2. 读取人物 appearance/polished_prompt，作为一致性约束。
3. 读取场景和道具提示词，建立资产表。
4. 逐镜头读取 universal_segment_text、video_prompt、frame_prompts，生成可拍摄分镜。
5. 输出时保留台词、音效、情绪强度和镜头运动。

## 项目风格

- 衣服设计天才302: 中国传统水墨画风格，泼墨写意技法，单色笔墨晕染，竹毫笔触肌理，极简留白构图，宣纸纸张质感，诗意朦胧云雾氛围，国画工笔与写意结合  / traditional Chinese ink wash painting, sumi-e style, monochrome brushwork, bamboo brush strokes, minimalist composition, generous negative space, xuan paper texture, poetic misty atmosphere, guohua style
- 黑莲花 · 第一章：替嫁（一）: 古风仙侠写实动画电影感，精致2D动漫线稿，古代中国玄幻，16:9，人物脸型与服饰连续一致，红烛暖光与雷雨冷光对比，浅景深，电影级构图，禁止现代物品、英文、水印、字幕、分屏、多余人物。  / polished 2D anime cinematic ancient Chinese fantasy, consistent faces and costumes, warm red candlelight versus cold lightning, shallow depth of field, refined clean linework, 16:9, no modern objects, no English text, no watermark, no subtitles, no split screen, no extra characters.
- 黑莲花: 国产二维古风插画，清瘦线稿与赛璐璐平涂，低饱和雅致配色，汉服与发饰精细刻画，亭台楼阁或山水留白，网文封面与番剧人设常见气质，干净无噪点数码绘  / Chinese 2D guofeng illustration, delicate linework and cel shading, soft muted elegant palette, detailed hanfu and hair ornaments, pavilion or misty landscape, web novel cover and donghua character art style, clean digital painting
- 参加恋综·版本A恋综正片: 韩式条漫纯爱画风，极简干净线稿，柔和粉彩与渐变，角色清秀少年感，竖构图留白，心跳初恋氛围，柔边阴影与高光，类似韩国恋爱类网漫  / Korean romance webtoon style, clean minimal linework, soft pastel gradients, delicate youthful characters, vertical scroll composition, innocent first love mood, soft cel shading and highlights, Korean BL or romance manhwa aesthetic
- 参加连综合*恋爱综正片: 超写实摄影风格，8K超清细节，精准自然光照，真实皮肤纹理，专业摄影机拍摄，RAW原片质感，超高清锐度，人物面部毛孔清晰可见  / photorealistic, ultra-detailed, 8k uhd, sharp focus, natural lighting, real skin texture, hyperrealism, professional photography, RAW photo
- 恋爱综艺测试: 超写实摄影风格，8K超清细节，精准自然光照，真实皮肤纹理，专业摄影机拍摄，RAW原片质感，超高清锐度，人物面部毛孔清晰可见  / photorealistic, ultra-detailed, 8k uhd, sharp focus, natural lighting, real skin texture, hyperrealism, professional photography, RAW photo
