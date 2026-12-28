import { Matrix4, Object3D, PerspectiveCamera } from "three"

// The static images and live view share a frame. A frame unit spans 100 pixels
// in the stills. The browser scales the frame to fit its available space.
export const landscape = { width: 970, height: 938, yaw: -0.405 }
export const portrait = { width: 796, height: 1150, yaw: -0.13 }

export function aimCamera(camera, width, height, frame) {
  const scale = 100 * Math.min(width / frame.width, height / frame.height)
  camera.aspect = width / height
  camera.fov = (2 * Math.atan(height / (32 * scale)) * 180) / Math.PI
  camera.position.set(0, 1.52, 16)
  camera.lookAt(0, -0.31, 0)
  camera.updateProjectionMatrix()
  camera.updateMatrixWorld()
}

export function pose(computer, yaw, pitch) {
  computer.rotation.set(pitch, yaw, 0, "YXZ")
  computer.position.y = 0.63
  computer.updateMatrixWorld()
}

// Project a 900 × 605 DOM surface onto the glass. The origin in CSS is
// already at the center of the viewport, so the matrix needs no translation.
const screenPlane = new Matrix4()
  .makeTranslation(-2.492, 0.32 + 1.675, 2.32)
  .multiply(new Matrix4().makeScale(4.984 / 900, -3.35 / 605, 1))

export function screenTransform(camera, computer, width, height) {
  const matrix = new Matrix4()
    .makeScale(width / 2, -height / 2, 0)
    .multiply(camera.projectionMatrix)
    .multiply(camera.matrixWorldInverse)
    .multiply(computer.matrixWorld)
    .multiply(screenPlane)
  const a = matrix.elements
  a[8] = 0
  a[9] = 0
  a[11] = 0
  a[10] = a[15]
  return `matrix3d(${a.map((n) => n / a[15]).join(",")})`
}

// Called by Astro at build time, before the browser has loaded Three.js.
export function initialTransform(frame) {
  const camera = new PerspectiveCamera(32, 1, 0.1, 80)
  const computer = new Object3D()
  aimCamera(camera, frame.width, frame.height, frame)
  pose(computer, frame.yaw, 0)
  return screenTransform(camera, computer, frame.width, frame.height)
}
