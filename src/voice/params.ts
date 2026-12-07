// Voice unifier v3 parameters (single source; mirrors the Python reference P3). Do not tune without re-running the
// acceptance check: the thresholds scale with the meeting's own similarity level (see unify.ts).
export const P3 = {
  UNIT_MAX: 16.0, // seconds: longest merged same-label turn
  MIN_EMB: 1.5, // seconds: shortest window that gets an embedding chunk
  CHUNK: 8.0, // seconds: longest centred chunk
  LONG: 6.0, // seconds: chunk length that may build clusters
  ALPHA: 0.75, // tau = 1 - ALPHA * mnn
  NNK: 3, // nearest neighbours per long unit for mnn
  TAU_MIN: 0.2,
  TAU_MAX: 0.8,
  MINSPK: 14.0, // seconds of chunk audio for a cluster to count as big
  SINGLE_REL: 0.85, // small cluster joins a big one at sim >= SINGLE_REL * mnn
  OVR_REL: 0.19, // short unit overrides its prior at sim gain >= OVR_REL * mnn
  OVR_MIN: 3.0, // seconds: shortest chunk allowed to override the prior
  WIN: 90.0, // seconds: neighbourhood for the label prior
  AGREE: 0.85, // do-no-harm gate: one-to-one agreement with the model labels
  VPG: 0.95, // do-no-harm gate: voice purity w.r.t. model labels
  MIN_LONG: 4,
  MIN_LONG_COVER: 0.5,
  SEP_MIN: 0.15,
  MNN_MIN: 0.45,
  MAX_SPK_ABS: 15,
};
export type VoiceParams = typeof P3;
