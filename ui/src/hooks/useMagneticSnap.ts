export function findNearestKeyframe(
  time: number,
  keyframes: number[]
): number | null {
  if (keyframes.length === 0) return null;

  let left = 0;
  let right = keyframes.length - 1;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    if (Math.abs(keyframes[mid] - time) < 1e-4) return keyframes[mid];
    if (keyframes[mid] < time) {
      left = mid + 1;
    } else {
      right = mid - 1;
    }
  }

  const clampIdx = (idx: number) => Math.max(0, Math.min(keyframes.length - 1, idx));
  let closest = keyframes[clampIdx(left)];
  let minDiff = Math.abs(closest - time);

  if (right >= 0) {
    const cand = keyframes[right];
    const diff = Math.abs(cand - time);
    if (diff < minDiff) {
      minDiff = diff;
      closest = cand;
    }
  }

  return closest;
}

export function snapToKeyframe(
  time: number,
  keyframes: number[],
  thresholdSec = 0.2
): number {
  const closest = findNearestKeyframe(time, keyframes);
  if (closest === null) return time;
  return Math.abs(closest - time) <= thresholdSec ? closest : time;
}
