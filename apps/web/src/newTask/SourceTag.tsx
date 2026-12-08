/** Beside a setting: "project default", or the "Changed" tag with ↺ Reset. */
export function SourceTag({
  changed,
  onReset,
  source = "project default",
}: {
  changed: boolean;
  onReset: () => void;
  source?: string;
}) {
  return changed ? (
    <em className="source-tag changed">
      {" "}
      Changed{" "}
      <button
        type="button"
        className="source-reset"
        title="Reset to the default"
        onClick={(event) => {
          event.preventDefault();
          onReset();
        }}
      >
        ↺ Reset
      </button>
    </em>
  ) : (
    <em className="source-tag"> {source}</em>
  );
}
