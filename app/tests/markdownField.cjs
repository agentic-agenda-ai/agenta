async function fillMarkdown(selector, value) {
  const input = document.querySelector(selector);
  if (!input) throw new Error(`fillMarkdown could not find ${selector}`);
  const current = () => input.getAttribute("data-markdown-value") ?? "";

  input.focus();
  document.execCommand("selectAll");
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  return await new Promise((resolve, reject) => {
    const check = () => {
      if (current() === value) {
        observer.disconnect();
        clearTimeout(timeout);
        resolve(true);
      }
    };
    const observer = new MutationObserver(check);
    observer.observe(input, {
      attributes: true,
      attributeFilter: ["data-markdown-value"],
      childList: true,
      subtree: true,
      characterData: true,
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error(`fillMarkdown expected ${selector} to become ${JSON.stringify(value)}, found ${JSON.stringify(current())}`));
    }, 5000);

    if (value === "") {
      if (current() !== "") {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
        if (current()) document.execCommand("delete", false);
      }
    } else if (current() !== value) {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", value);
      input.dispatchEvent(new ClipboardEvent("paste", {
        clipboardData,
        bubbles: true,
        cancelable: true,
      }));
    }
    check();
  });
}

module.exports = { fillMarkdown };
