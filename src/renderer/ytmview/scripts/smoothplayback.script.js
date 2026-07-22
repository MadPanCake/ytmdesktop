(function (configuredPauseFadeMs, configuredPlayFadeMs, configuredPauseFadeGamma, configuredPlayFadeGamma) {
  const playerBar = document.querySelector('ytmusic-app-layout>ytmusic-player-bar');
  const playerApi = playerBar?.playerApi;

  if (!playerApi || playerApi.__ytmdSmoothPlaybackInstalled) return;

  const clampDuration = (duration, fallback) => {
    const numericDuration = Number(duration);
    return Number.isFinite(numericDuration) ? Math.max(50, Math.min(1000, numericDuration)) : fallback;
  };
  const clampGamma = (gamma, fallback) => {
    const numericGamma = Number(gamma);
    return Number.isFinite(numericGamma) ? Math.max(0.2, Math.min(3, numericGamma)) : fallback;
  };
  window.__YTMD_SMOOTH_PLAYBACK_CONFIG__ = {
    pauseFadeMs: clampDuration(configuredPauseFadeMs, 280),
    playFadeMs: clampDuration(configuredPlayFadeMs, 340),
    pauseFadeGamma: clampGamma(configuredPauseFadeGamma, 0.5),
    playFadeGamma: clampGamma(configuredPlayFadeGamma, 0.5)
  };

  const pauseSettleMs = 20;
  const mediaGraphs = new WeakMap();
  const originalPauseVideo = playerApi.pauseVideo.bind(playerApi);
  const originalPlayVideo = playerApi.playVideo.bind(playerApi);

  let transitionId = 0;
  let pauseTimeout = null;

  function getMediaElement() {
    const mediaElements = [...document.querySelectorAll('audio, video')];
    return mediaElements.find(media => !media.paused && !media.ended) ?? mediaElements[0] ?? null;
  }

  function getMediaGraph() {
    const media = getMediaElement();
    if (!media) return null;

    const existingGraph = mediaGraphs.get(media);
    if (existingGraph) return existingGraph;

    // Chromium only allows a new AudioContext after the page has received a
    // user gesture. Keep first-start companion commands working until then.
    if (media.paused && navigator.userActivation && !navigator.userActivation.hasBeenActive) return null;

    try {
      const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
      if (!AudioContextClass) return null;

      const context = new AudioContextClass();
      const source = context.createMediaElementSource(media);
      const gain = context.createGain();

      source.connect(gain);
      gain.connect(context.destination);

      const graph = {context, gain};
      mediaGraphs.set(media, graph);
      return graph;
    } catch {
      return null;
    }
  }

  function cancelGainAutomation(graph) {
    const now = graph.context.currentTime;
    if (typeof graph.gain.gain.cancelAndHoldAtTime === 'function') {
      graph.gain.gain.cancelAndHoldAtTime(now);
    } else {
      const currentGain = graph.gain.gain.value;
      graph.gain.gain.cancelScheduledValues(now);
      graph.gain.gain.setValueAtTime(currentGain, now);
    }
    return now;
  }

  function rampGain(graph, target, durationMs, gamma) {
    const now = cancelGainAutomation(graph);
    const start = graph.gain.gain.value;
    const safeGamma = clampGamma(gamma, 0.5);
    const sampleCount = Math.max(32, Math.min(256, Math.ceil(durationMs / 4)));
    const curve = new Float32Array(sampleCount);

    for (let index = 0; index < sampleCount; index++) {
      const progress = index / (sampleCount - 1);
      curve[index] = target >= start
        ? start + (target - start) * progress ** safeGamma
        : target + (start - target) * (1 - progress) ** safeGamma;
    }

    graph.gain.gain.setValueCurveAtTime(curve, now, durationMs / 1000);
  }

  function resumeContext(graph) {
    if (graph.context.state === 'suspended') {
      void graph.context.resume().catch(() => {});
    }
  }

  playerApi.pauseVideo = function (...args) {
    const currentTransitionId = ++transitionId;
    if (pauseTimeout !== null) clearTimeout(pauseTimeout);

    const graph = getMediaGraph();
    if (!graph || !playerBar.playing) return originalPauseVideo(...args);

    const pauseFadeMs = clampDuration(window.__YTMD_SMOOTH_PLAYBACK_CONFIG__.pauseFadeMs, 280);
    resumeContext(graph);
    rampGain(graph, 0, pauseFadeMs, window.__YTMD_SMOOTH_PLAYBACK_CONFIG__.pauseFadeGamma);

    pauseTimeout = setTimeout(() => {
      pauseTimeout = null;
      if (currentTransitionId !== transitionId) return;

      originalPauseVideo(...args);
    }, pauseFadeMs + pauseSettleMs);
  };

  playerApi.playVideo = function (...args) {
    ++transitionId;
    if (pauseTimeout !== null) {
      clearTimeout(pauseTimeout);
      pauseTimeout = null;
    }

    const graph = getMediaGraph();
    if (!graph) return originalPlayVideo(...args);

    const playFadeMs = clampDuration(window.__YTMD_SMOOTH_PLAYBACK_CONFIG__.playFadeMs, 340);
    resumeContext(graph);
    const now = cancelGainAutomation(graph);
    graph.gain.gain.setValueAtTime(0, now);

    const result = originalPlayVideo(...args);
    rampGain(graph, 1, playFadeMs, window.__YTMD_SMOOTH_PLAYBACK_CONFIG__.playFadeGamma);
    return result;
  };

  Object.defineProperty(playerApi, '__ytmdSmoothPlaybackInstalled', {
    value: true,
    configurable: false,
    enumerable: false,
    writable: false
  });
});
