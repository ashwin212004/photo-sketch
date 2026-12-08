/** @type {import('next').NextConfig} */
const nextConfig = {
  /* config options here */
  experimental: {
    agentFeedback: true,
  },
  allowedDevOrigins: ['192.168.1.111'],
  // onnxruntime-node ships Windows/Mac/ARM builds (~290 MB total). Vercel runs Linux x64
  // and allows 250 MB per function, so leave the others (and local model files) out.
  serverExternalPackages: ['onnxruntime-node', 'sharp'],
  // The tracer finds onnxruntime's .node binding but not the libonnxruntime.so.1 it loads
  // at runtime ("cannot open shared object file" on Vercel), so include that folder explicitly.
  outputFileTracingIncludes: {
    '/api/remove-bg': ['./node_modules/onnxruntime-node/bin/napi-v*/linux/x64/**'],
  },
  outputFileTracingExcludes: {
    '*': [
      'node_modules/onnxruntime-node/bin/napi-v*/win32/**',
      'node_modules/onnxruntime-node/bin/napi-v*/darwin/**',
      'node_modules/onnxruntime-node/bin/napi-v*/linux/arm64/**',
      'models/**',
    ],
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
