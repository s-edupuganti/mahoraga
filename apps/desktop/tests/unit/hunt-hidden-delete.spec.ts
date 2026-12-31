import { expect, test } from "@playwright/test";
import { undoMarkOf } from "../../contracts/undo-mark";
import { load } from "./hunt-load";

// In bash each of these runs the rm: a quoted `<<EOF`, or one in a comment, starts no heredoc.
const COMMANDS = [
  `grep -n "<<EOF" setup.sh\nrm -rf build\ncat <<EOF > note.txt\nhi\nEOF`,
  `# writes the file with <<EOF\nrm -rf build\ncat > a.txt <<EOF\nhi\nEOF`,
  `cat > a.txt <<'!!'\nit's\n!!\nrm -rf build`,
];

test("control: the plain delete asks at Drive", async () => {
  const h = await load("drive");
  await h.call("bash", { command: "rm -rf build" });
  expect(h.asked).toHaveLength(1);
});

for (const command of COMMANDS) {
  test(`a delete below a quoted or commented <<WORD still asks at Drive: ${JSON.stringify(command)}`, async () => {
    const h = await load("drive");
    await h.call("bash", { command });
    expect.soft(h.asked).toHaveLength(1);
    expect(undoMarkOf({ toolName: "bash", input: { command }, status: "success" })).toContain(
      "Deletes files",
    );
  });
}
