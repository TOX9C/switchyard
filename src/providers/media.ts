import { modelId, type ModelId } from "../domain/ids.ts";

export type MediaCapability = "image-generation" | "speech-to-text" | "text-to-speech" | "image-to-text";
export type MediaOperation = MediaCapability;

// Hosted NVIDIA media is absent from integrate.api.nvidia.com/v1/models.
// Keep this explicit: a model is callable only when its wire adapter is known.
const NVIDIA_MEDIA_MODELS: Readonly<Record<string, readonly MediaCapability[]>> = {
	"black-forest-labs/flux-3-image-klein": ["image-generation"],
	"google/gemma-3-12b-it": ["image-to-text"],
	"nvidia/magpie-tts-multilingual": ["text-to-speech"],
	"nvidia/parakeet-ctc-0.6b-asr": ["speech-to-text"],
};

export function mediaCapabilities(provider: string, model: string): readonly MediaCapability[] {
	return provider === "nvidia" ? (NVIDIA_MEDIA_MODELS[model] ?? []) : [];
}

export function mediaModels(provider: string): ModelId[] {
	return provider === "nvidia" ? Object.keys(NVIDIA_MEDIA_MODELS).map((id) => modelId(id)) : [];
}
