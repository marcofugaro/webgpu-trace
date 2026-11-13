/**
 * Web Audio with no sound, for pages that play some: nodes connect, sources start and stop, and
 * `decodeAudioData` gives an empty buffer.
 */
class AudioParam {
  constructor(value) {
    this.value = value
    this.defaultValue = value
  }
}
for (const method of [
  'setValueAtTime',
  'linearRampToValueAtTime',
  'exponentialRampToValueAtTime',
  'setTargetAtTime',
  'setValueCurveAtTime',
  'cancelScheduledValues',
  'cancelAndHoldAtTime',
]) {
  AudioParam.prototype[method] = function () {
    return this
  }
}

class AudioNode extends EventTarget {
  constructor(context, params = {}, properties = {}) {
    super()
    this.context = context
    for (const [name, value] of Object.entries(params)) this[name] = new AudioParam(value)
    Object.assign(this, properties)
  }

  connect(destination) {
    return destination
  }

  disconnect() {}

  start() {}

  stop() {}
}

class AudioBuffer {
  #channels

  constructor({ numberOfChannels = 1, length = 1, sampleRate = 48000 } = {}) {
    Object.assign(this, { numberOfChannels, length, sampleRate, duration: length / sampleRate })
    this.#channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
  }

  getChannelData(channel) {
    return this.#channels[channel]
  }

  copyFromChannel(destination, channel, offset = 0) {
    destination.set(this.#channels[channel].subarray(offset, offset + destination.length))
  }

  copyToChannel(source, channel, offset = 0) {
    this.#channels[channel].set(source, offset)
  }
}

export class AudioContext extends EventTarget {
  state = 'running'
  sampleRate = 48000
  baseLatency = 0
  outputLatency = 0
  onstatechange = null
  #start = performance.now()

  constructor() {
    super()
    this.destination = new AudioNode(this, {}, { maxChannelCount: 2 })
    this.listener = new AudioNode(this, { positionX: 0, positionY: 0, positionZ: 0 })
  }

  get currentTime() {
    return (performance.now() - this.#start) / 1000
  }

  createGain() {
    return new AudioNode(this, { gain: 1 })
  }

  createOscillator() {
    return new AudioNode(this, { frequency: 440, detune: 0 }, { type: 'sine', onended: null })
  }

  createBufferSource() {
    return new AudioNode(this, { playbackRate: 1, detune: 0 }, { buffer: null, loop: false, onended: null })
  }

  createBiquadFilter() {
    return new AudioNode(this, { frequency: 350, Q: 1, gain: 0, detune: 0 }, { type: 'lowpass' })
  }

  createStereoPanner() {
    return new AudioNode(this, { pan: 0 })
  }

  createDelay() {
    return new AudioNode(this, { delayTime: 0 })
  }

  createDynamicsCompressor() {
    return new AudioNode(this, { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 }, { reduction: 0 })
  }

  createPanner() {
    return new AudioNode(this, {
      positionX: 0,
      positionY: 0,
      positionZ: 0,
      orientationX: 1,
      orientationY: 0,
      orientationZ: 0,
    })
  }

  createConvolver() {
    return new AudioNode(this, {}, { buffer: null, normalize: true })
  }

  createWaveShaper() {
    return new AudioNode(this, {}, { curve: null, oversample: 'none' })
  }

  createAnalyser() {
    return new AudioNode(
      this,
      {},
      {
        fftSize: 2048,
        frequencyBinCount: 1024,
        getByteFrequencyData() {},
        getByteTimeDomainData() {},
        getFloatFrequencyData() {},
        getFloatTimeDomainData() {},
      },
    )
  }

  createBuffer(numberOfChannels, length, sampleRate) {
    return new AudioBuffer({ numberOfChannels, length, sampleRate })
  }

  decodeAudioData(data, onSuccess) {
    const buffer = new AudioBuffer({ sampleRate: this.sampleRate })
    onSuccess?.(buffer)
    return Promise.resolve(buffer)
  }

  resume() {
    this.state = 'running'
    return Promise.resolve()
  }

  suspend() {
    this.state = 'suspended'
    return Promise.resolve()
  }

  close() {
    this.state = 'closed'
    return Promise.resolve()
  }
}
