// 0.4 groups operations by service. Keep the existing probes usable on 0.3.
export function forgeOperations(forge) {
  if (typeof forge.watch === 'function') return forge
  return {
    watch: forge.status.watch.bind(forge.status),
    fetchChecks: forge.status.fetchChecks.bind(forge.status),
    diff: forge.code.diff.bind(forge.code),
    fileText: forge.code.fileText.bind(forge.code),
    readReview: forge.review.read.bind(forge.review),
    writeReview: forge.review.write.bind(forge.review),
  }
}
