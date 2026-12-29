import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

const admin = readFileSync(new URL("../src/admin-ui/admin.js", import.meta.url), "utf8");
const shared = admin.slice(admin.indexOf("const audioDeleteDialog"), admin.indexOf("async function confirmEpisodeDelete"));
const script = shared + readFileSync(new URL("../src/admin-ui/audio-review.js", import.meta.url), "utf8");
const file = { filename: "<private> låt.mp3", bytes: 42, modifiedAt: "2026-12-20T08:30:00Z", reviewId: "first" };

// Only the DOM used by the review panel. Run its real event handlers with a controlled clock.
class Node {
    constructor(readonly tag: string, public textContent = "") {}
    children: Node[] = [];
    parent?: Node;
    dataset = {};
    classList = { add() {}, remove() {} };
    disabled = false;
    hidden = false;
    open = false;
    returnValue = "";
    src = "";
    handlers = new Map<string, () => Promise<void> | void>();
    addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
    click() { if (!this.disabled) return this.handlers.get("click")!(); }
    showModal() { this.open = true; }
    close(value: string) { this.open = false; this.returnValue = value; this.handlers.get("close")!(); }
    append(...nodes: Node[]) { for (const node of nodes) node.parent = this; this.children.push(...nodes); }
    get isConnected() { return !!this.parent; }
    remove() {
        if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this);
        this.parent = undefined;
    }
    replaceChildren() { this.children = []; }
    setAttribute() {}
    removeAttribute() {}
    play = vi.fn(async () => {});
    pause = vi.fn();
    load = vi.fn();
    focus = vi.fn();
}

function panel() {
    vi.useFakeTimers();
    const apiFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const loadHealth = vi.fn();
    const showToast = vi.fn();
    const nodes = new Map<string, Node>();
    function get(id: string) {
        if (!nodes.has(id)) nodes.set(id, new Node(id));
        return nodes.get(id)!;
    }
    const ui = new Script(script + "\n({renderAudioReview, closeAudioReview})").runInNewContext({
        document: { getElementById: get, createElement: (tag: string) => new Node(tag) },
        window: new Node("window"), episodeAudio: get("episodeAudio"),
        historyElement: (tag: string, text?: string) => new Node(tag, text),
        formatLogTimestamp: String, apiFetch, showToast, loadHealth, setInterval, clearInterval,
    });
    const details = {
        disk: { writable: true, truncated: false, unreferenced: 1, unreferencedFiles: [file] },
        recoveryMode: false, jobs: { running: 0, queued: 0 },
    };
    const refresh = () => ui.renderAudioReview(details);
    get("unreferencedAudio").open = true;
    refresh();
    const list = get("audioFiles");
    const row = list.children[0];
    const [preview, remove] = row.children[1].children;
    async function confirm(value = "delete") {
        const pending = remove.click();
        const dialog = get("audioDeleteDialog");
        expect(dialog.open).toBe(true);
        expect(get("audioDeleteName").textContent).toBe(file.filename);
        expect(get("audioDeleteConfirm").textContent).toBe("Delete MP3");
        expect(get("audioDeleteHint").textContent).toContain("10 seconds");
        dialog.close(value);
        await pending;
    }
    return { list, row, preview, remove, confirm, details, refresh, apiFetch, showToast, loadHealth, close: ui.closeAudioReview };
}

afterEach(() => { vi.useRealTimers(); });

it("loads audio only on demand and keeps the same playing element across health polls", () => {
    const { row, preview, refresh } = panel();
    expect(row.children).toHaveLength(2);
    preview.click();
    const player = row.children[2];
    expect(player.src).toBe("/api/unreferenced-audio/first");
    expect(player.play).toHaveBeenCalledOnce();
    refresh();
    expect(row.children[2]).toBe(player);
    expect(player.pause).not.toHaveBeenCalled();
    preview.click();
    expect(player.pause).toHaveBeenCalledOnce();
    expect(row.children).toHaveLength(2);
});

it("sends no request after canceling the dialog or using Undo during a poll", async () => {
    const { confirm, refresh, remove, apiFetch, row } = panel();
    await confirm("cancel");
    await vi.advanceTimersByTimeAsync(11000);
    await confirm();
    const timer = row.children[0].children[2];
    expect(timer.textContent).toBe("Deleting in 10 s");
    await vi.advanceTimersByTimeAsync(9000);
    expect(timer.textContent).toBe("Deleting in 1 s");
    refresh();
    expect(remove.textContent).toBe("Undo");
    await remove.click();
    expect(remove.textContent).toBe("Delete");
    await vi.advanceTimersByTimeAsync(11000);
    expect(apiFetch).not.toHaveBeenCalled();
});

it.each(["replace", "recovery", "busy", "partial", "leave"])("cancels a pending deletion on %s", async change => {
    const { confirm, details, refresh, close, apiFetch, showToast } = panel();
    await confirm();
    if (change === "replace") details.disk.unreferencedFiles = [{ ...file, reviewId: "new" }];
    if (change === "recovery") details.recoveryMode = true;
    if (change === "busy") details.jobs.queued = 1;
    if (change === "partial") details.disk.truncated = true;
    if (change === "leave") close();
    refresh();
    if (change === "replace") expect(showToast).toHaveBeenCalledWith(expect.stringContaining("canceled"), "warning");
    await vi.advanceTimersByTimeAsync(11000);
    expect(apiFetch).not.toHaveBeenCalled();
});

it("sends one confirmed deletion after ten seconds and refreshes the counts", async () => {
    const { confirm, refresh, apiFetch, loadHealth, showToast } = panel();
    await confirm();
    refresh();
    await vi.advanceTimersByTimeAsync(9999);
    expect(apiFetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(apiFetch).toHaveBeenCalledExactlyOnceWith("/api/unreferenced-audio/first", {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: '{"confirm":true}',
    });
    expect(showToast).toHaveBeenCalledWith("MP3 deleted.");
    expect(loadHealth).toHaveBeenCalledOnce();
});

it("explains refusals and refreshes without retrying", async () => {
    const { apiFetch, showToast, loadHealth, confirm, refresh, remove } = panel();
    apiFetch.mockResolvedValueOnce(Response.json({ error: "Wait for active jobs." }, { status: 409 }));
    await confirm();
    await vi.advanceTimersByTimeAsync(20000);
    expect(showToast).toHaveBeenCalledWith("Wait for active jobs.", "error", expect.any(Number));
    expect(apiFetch).toHaveBeenCalledOnce();
    expect(loadHealth).toHaveBeenCalledOnce();
    refresh();
    expect(remove.disabled).toBe(false);
});
