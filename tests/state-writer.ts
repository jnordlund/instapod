import { StateManager } from "../src/state.js";

const state = new StateManager(process.argv[2]);
const episode = {
    bookmarkId: "child", title: "Child", source: "example.com",
    filename: "child.mp3", duration: 10, pubDate: "2026-02-01T00:00:00Z",
};

// Pause during serialization, after the read and before the atomic rename.
// This lets the test exercise real contention or kill an in-flight writer.
const pending = {
    ...episode,
    toJSON() {
        process.send!("writing");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0,
            process.argv[3] === "crash" ? 10_000 : 200);
        return episode;
    },
};
state.addProcessed(pending);
for (let i = 0; i < 10; i++) {
    state.addProcessed({ ...episode, bookmarkId: `child-${i}` });
}
state.updateLastRun();
