// onnxruntime has built-in telemetry that reports to Microsoft (OneCollector):
// CPU model, RAM, OS, VM detection, timezone, language, network type, session events.
// Zen Voice keeps everything on this server, so it is switched off before onnxruntime
// loads. Imported first by engine.js; set ORT_DISABLE_TELEMETRY=0 to opt back in.
process.env.ORT_DISABLE_TELEMETRY ??= "1";
