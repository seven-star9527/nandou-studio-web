const reveal = {
  name: '商品亮相',
  prompt: '从完整商品构图开场，镜头沿光轴缓慢推进，商品保持静止。让画面自然停在能看清整体轮廓的位置。保留实物的形状、颜色和现有标识。',
};
const detail = {
  name: '细节特写',
  prompt: '以画面中已可见的一处商品细节为焦点，镜头近距离缓慢横移，保持焦点稳定。让原有光线带出轮廓与表面层次，最后停在细节最清楚的位置。',
};
const finish = {
  name: '留白收尾',
  prompt: '镜头缓慢后拉至完整商品构图，保持商品静止，在一侧留下可排版的干净区域。镜头减速并停住，画面留白保持稳定。',
};
const movement = {
  name: '轻环绕',
  prompt: '让镜头沿商品正前方做小幅弧线移动，始终保持商品居中。通过背景视差表现空间感，保留原有光线方向与比例，停在能够看清商品轮廓的位置。',
};

export const videoPromptTemplates = [reveal, detail, movement, finish];

export const videoSequenceTemplates = [
  { name: '商品广告', shots: [reveal, detail, finish] },
  { name: '细节巡览', shots: [movement, detail, {
    name: '整体回看',
    prompt: '从可见细节附近平缓后拉，焦点随镜头过渡到商品整体。沿用前一镜的光线和背景，最后让完整轮廓保持稳定。',
  }] },
  { name: '上新预告', shots: [{
    name: '首屏定焦',
    prompt: '商品在画面中轴清楚出现。镜头短距离推进，迅速建立视觉焦点，保持主体完整，上下留出排版空间。',
  }, detail, finish] },
];
