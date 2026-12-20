## What changed

Name the rewrite and the MiniMax H3 Image behaviour that made it necessary — not
what you did, but which property of this model you did it for. Its place in the
example above:

```
===SEGMENT: What changed===
Turned a one-line brief into the detailed whole-image description the model expects — opening line, background, a top-to-bottom walk of the frame, a light sentence and one closing composition sentence — because MiniMax H3 Image reads its prompt through a Qwen3-VL encoder trained on long literal descriptions, and the official pipeline expands short prompts before generation. Kept every element the brief named, since instruction following is this model's strength, and dropped quality boosters because the checkpoint is distilled to six steps with no classifier-free guidance.
```

Also name any quality boosters, aspect ratios or weight syntax you stripped, so
the person can see they went and why.
