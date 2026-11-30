import { receiver } from "../tests/test_receiver.js";
receiver.listen(4000, "0.0.0.0", () => {
  console.log("Demo receiver listening on port 4000");
});