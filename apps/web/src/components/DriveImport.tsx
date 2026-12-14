import { DRIVE_SCOPE, DRIVE_VIDEO_MIME_TYPES } from "@capturecat/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { authClient, errorMessage, fetchPublicConfig, useTRPC, type PublicConfig } from "../lib";
import { Button } from "./ui";

/* Minimal typings for the parts of Google Picker we use (loaded at runtime from Google). */
interface PickerDoc {
  id: string;
}
interface PickerResult {
  action: string;
  docs?: PickerDoc[];
}
interface GooglePickerNs {
  DocsView: new (viewId?: string) => { setMimeTypes(m: string): unknown; setIncludeFolders(b: boolean): unknown };
  ViewId: { DOCS_VIDEOS: string };
  Action: { PICKED: string };
  Feature: { MULTISELECT_ENABLED: string };
  PickerBuilder: new () => PickerBuilder;
}
interface PickerBuilder {
  addView(v: unknown): PickerBuilder;
  setOAuthToken(t: string): PickerBuilder;
  setDeveloperKey(k: string): PickerBuilder;
  setAppId(id: string): PickerBuilder;
  enableFeature(f: string): PickerBuilder;
  setCallback(cb: (r: PickerResult) => void): PickerBuilder;
  build(): { setVisible(v: boolean): void };
}
declare global {
  interface Window {
    gapi?: { load(name: string, cb: () => void): void };
    google?: { picker?: GooglePickerNs };
  }
}

let pickerLoading: Promise<GooglePickerNs> | null = null;
function loadPicker(): Promise<GooglePickerNs> {
  pickerLoading ??= new Promise<GooglePickerNs>((resolve, reject) => {
    const done = () => window.gapi!.load("picker", () => resolve(window.google!.picker!));
    if (window.gapi) return done();
    const s = document.createElement("script");
    s.src = "https://apis.google.com/js/api.js";
    s.async = true;
    s.onload = done;
    s.onerror = () => {
      pickerLoading = null;
      reject(new Error("Couldn't load Google Picker."));
    };
    document.head.appendChild(s);
  });
  return pickerLoading;
}

/**
 * "Add from Google Drive": the file stays in the user's Drive and is streamed through the
 * API (owner's token). Connecting asks Google for drive.file only, so Capture Cat can open
 * just the files picked here, never the rest of the Drive.
 */
export function DriveImport({ disabled }: { disabled?: boolean }) {
  const trpc = useTRPC();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const cfg = useQuery({ queryKey: ["public-config"], queryFn: fetchPublicConfig, staleTime: Infinity });
  const drive = cfg.data?.drive ?? null;
  const status = useQuery({ ...trpc.drive.status.queryOptions(), enabled: !!drive });
  const pickerToken = useMutation(trpc.drive.pickerToken.mutationOptions());
  const add = useMutation(trpc.drive.addVideo.mutationOptions());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mockId, setMockId] = useState("");

  if (!drive || !status.data?.enabled) return null;

  const addIds = async (ids: string[]) => {
    setError(null);
    setBusy(true);
    try {
      let last: string | null = null;
      for (const fileId of ids) last = (await add.mutateAsync({ fileId })).id;
      await qc.invalidateQueries({ queryKey: trpc.videos.library.queryKey() });
      if (ids.length === 1 && last) void navigate({ to: "/v/$videoId", params: { videoId: last } });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    setError(null);
    const res = await authClient.linkSocial({
      provider: "google",
      scopes: [DRIVE_SCOPE],
      callbackURL: "/library",
      errorCallbackURL: "/library",
      // Ask again so Google returns a refresh token (playback works while you're offline).
      additionalParams: { prompt: "consent" },
    });
    if (res.error) setError(res.error.message ?? "Couldn't connect Google Drive.");
  };

  const pick = async (d: NonNullable<PublicConfig["drive"]>) => {
    setError(null);
    try {
      const [picker, { accessToken }] = await Promise.all([loadPicker(), pickerToken.mutateAsync()]);
      const view = new picker.DocsView(picker.ViewId.DOCS_VIDEOS);
      view.setMimeTypes(DRIVE_VIDEO_MIME_TYPES.join(","));
      view.setIncludeFolders(true);
      new picker.PickerBuilder()
        .addView(view)
        .enableFeature(picker.Feature.MULTISELECT_ENABLED)
        .setOAuthToken(accessToken)
        .setDeveloperKey(d.pickerApiKey!)
        .setAppId(d.appId!)
        .setCallback((r) => {
          if (r.action === picker.Action.PICKED && r.docs?.length) void addIds(r.docs.map((x) => x.id));
        })
        .build()
        .setVisible(true);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="rounded-xl border border-border bg-surface p-4" data-testid="drive-import">
      <p className="font-medium">Add from Google Drive</p>
      <p className="text-xs text-muted mt-1">
        The video stays in your Drive and is streamed through Capture Cat, so it uses none of your storage. If you make it
        public, every signed-in user can watch it, even if the file isn't shared in Drive. It isn't converted: MP4
        (H.264/AAC) or WebM plays everywhere.
      </p>
      {drive.mock ? (
        <form
          className="mt-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (mockId.trim()) void addIds([mockId.trim()]);
          }}
        >
          <input
            value={mockId}
            onChange={(e) => setMockId(e.target.value)}
            placeholder="Mock Drive file id"
            aria-label="Mock Drive file id"
            className="min-w-0 flex-1 rounded-lg bg-surface-2 border border-border px-2.5 py-1.5 text-sm"
          />
          <Button type="submit" disabled={disabled || busy || !mockId.trim()}>
            Add
          </Button>
        </form>
      ) : status.data.connected ? (
        <Button className="mt-3" disabled={disabled || busy} onClick={() => void pick(drive)}>
          {busy ? "Adding…" : "Choose from Google Drive"}
        </Button>
      ) : (
        <Button className="mt-3" disabled={disabled} onClick={() => void connect()}>
          Connect Google Drive
        </Button>
      )}
      {error && <p className="text-xs text-red-300 mt-2">{error}</p>}
    </div>
  );
}
