// Runs in a blank page. The only source is a canvas drawn here.
export function prepareFixture(transport) {
  function canvas() {
    const element = document.createElement("canvas");
    element.width = 320;
    element.height = 160;
    return element.getContext("2d", { willReadFrequently: true });
  }
  const source = canvas();
  const received = canvas();
  let instruction;
  let frames = 0;
  let encodedBytes = 0;
  let started;
  let ticker;
  let callback;
  let encoder;
  const video = document.createElement("video");

  // The simulated proposer sees only received pixels and the latest typed instruction.
  // A black or white patch identifies the scene even if video frames arrive late.
  function propose(pixels, { text, revision }) {
    const scene = pixels.getImageData(10, 10, 1, 1).data[0] > 128 ? 2 : 1;
    function color(x) {
      const [r, , b] = pixels.getImageData(x, 80, 1, 1).data;
      if (r > b + 100) return "red";
      if (b > r + 100) return "blue";
    }
    for (const [x, side] of [
      [80, "left"],
      [240, "right"],
    ]) {
      if (text === "Choose " + color(x)) return window.submit({ scene, revision, side });
    }
    throw new Error("No matching target");
  }

  function show(scene, redLeft) {
    source.fillStyle = "#333";
    source.fillRect(0, 0, 320, 160);
    source.fillStyle = scene === 1 ? "black" : "white";
    source.fillRect(0, 0, 20, 20);
    source.fillStyle = redLeft ? "red" : "blue";
    source.fillRect(40, 40, 80, 80);
    source.fillStyle = redLeft ? "blue" : "red";
    source.fillRect(200, 40, 80, 80);
  }

  function startVideo() {
    const stream = source.canvas.captureStream(10);
    if (stream.getAudioTracks().length || stream.getVideoTracks().length !== 1) {
      throw new Error("Expected one canvas video track only");
    }
    video.muted = true;
    video.srcObject = stream;
    // Count local encoded volume in parallel. The classifier reads the track before encoding.
    encoder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    encoder.ondataavailable = ({ data }) => {
      encodedBytes += data.size;
    };
    encoder.start();
    function onFrame() {
      frames++;
      received.drawImage(video, 0, 0);
      propose(received, instruction);
      callback = video.requestVideoFrameCallback(onFrame);
    }
    callback = video.requestVideoFrameCallback(onFrame);
    return video.play();
  }

  window.present = async ({ scene, redLeft, text, revision }) => {
    instruction = { text, revision };
    if (started === undefined) {
      started = performance.now();
      // Both transports see the same motion unrelated to the targets.
      let x = 0;
      ticker = setInterval(() => {
        source.fillStyle = "#333";
        source.fillRect(0, 140, 320, 20);
        source.fillStyle = "white";
        source.fillRect(x, 144, 12, 12);
        x = (x + 8) % 300;
      }, 50);
    }
    if (redLeft !== undefined) show(scene, redLeft);
    if (transport === "canvas-video") {
      if (!encoder) await startVideo();
      return;
    }
    // The fixture announces a layout change. Text-only corrections reuse the last image.
    if (redLeft !== undefined) {
      const jpeg = await new Promise((resolve) =>
        source.canvas.toBlob(resolve, "image/jpeg", 0.85),
      );
      encodedBytes += jpeg.size;
      const bitmap = await createImageBitmap(jpeg);
      received.drawImage(bitmap, 0, 0);
      bitmap.close();
      frames++;
    }
    await propose(received, instruction);
  };

  window.finish = async () => {
    const elapsedMs = performance.now() - started;
    clearInterval(ticker);
    if (encoder) {
      video.cancelVideoFrameCallback(callback);
      const stopped = new Promise((resolve) => {
        encoder.onstop = resolve;
      });
      encoder.stop();
      await stopped;
      video.srcObject.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
    }
    return {
      frames,
      elapsedMs: Math.round(elapsedMs),
      deliveredFps: Math.round((frames * 10000) / elapsedMs) / 10,
      encodedBytes,
    };
  };
}
