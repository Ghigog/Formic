import { describe, expect, it } from "vitest";
import { classifyNotice } from "./notice";
import { acceptsMockupOffer, mockupAccepted, askedIn, mockupOffered, mockupShown, questionMessage, questionNotice, answerNote, isQuestion, MAX_QUESTIONS, questionReason, questionsFromSummary } from "./question";

describe("a question for the person", () => {
  const one = { question: "Should the bell hang from a string?", why: "It sets how it rings.", proposal: "", because: "" };

  it("is its own notice, neither a failure nor an alert", () => {
    const reason = questionReason("The Product Agent", [one]);
    expect(isQuestion(reason)).toBe(true);
    expect(classifyNotice({ status: "blocked", stalledIn: "backlog", blockedReason: reason })).toMatchObject({
      severity: "question",
      title: "Should the bell hang from a string?",
      shortDescription: "",
    });
  });

  it("says who is waiting and how to answer", () => {
    expect(questionReason("The Coder Agent", [one])).toContain("The Coder Agent is waiting for your answer. Reply in this card's chat");
  });

  it("numbers several and keeps no more than the cap", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ question: `Q${i + 1}?`, why: "", proposal: "", because: "" }));
    const reason = questionReason("The Product Agent", many);
    expect(reason).toContain(`${MAX_QUESTIONS}. Q${MAX_QUESTIONS}?`);
    expect(reason).not.toContain(`Q${MAX_QUESTIONS + 1}?`);
  });

  it("puts the answer beside the question for the agent that asked", () => {
    const note = answerNote(questionReason("The Product Agent", [one]), "Yes, a string.");
    expect(note).toBe("You asked the person:\nShould the bell hang from a string?\n   Why: It sets how it rings.\n\nThey answered: Yes, a string.");
  });

  it("does not mistake an ordinary stop for a question", () => {
    expect(isQuestion("Tests failed")).toBe(false);
    expect(isQuestion(null)).toBe(false);
  });
});

describe("a CLI agent's questions", () => {
  it("are read from the summary's \"Question for you:\" section", () => {
    const summary = "Asked about the bell\n\nNothing changed yet.\n\nQuestion for you:\n- Should a tap ring it? Why: misclicks.\n- Gold first?\n\nPlan:\n- [ ] Build it";
    expect(questionsFromSummary(summary)).toEqual([
      { question: "Should a tap ring it?", why: "misclicks.", proposal: "", because: "" },
      { question: "Gold first?", why: "", proposal: "", because: "" },
    ]);
  });

  it("carry the agent's proposal, its because and any objection", () => {
    const summary = "Question for you:\n- Tap or swing? Why: misclicks. Proposal: Swing only. Because: it is what was asked. Objection: the target is tiny.";
    const [q] = questionsFromSummary(summary);
    expect(q).toEqual({
      question: "Tap or swing?",
      why: "misclicks.",
      proposal: "Swing only.",
      because: "it is what was asked.",
      objection: "the target is tiny.",
    });
    expect(questionReason("The Coder Agent", [q!])).toContain(
      "Tap or swing?\n   Why: misclicks.\n   Proposal: Swing only.\n   Because: it is what was asked.\n   Objection: the target is tiny.",
    );
  });

  it("are none when the summary asks nothing", () => {
    expect(questionsFromSummary("Done\n\nPlan:\n- [x] it")).toEqual([]);
  });
});

describe("a question's notice and chat message", () => {
  const reason = questionReason("The Product Agent", [{ question: "Silver or gold?", why: "It sets the unlock.", proposal: "", because: "" }]);

  it("names who asks, not what", () => {
    expect(questionNotice(reason)).toBe("Question for you from The Product Agent.");
    expect(questionNotice(reason)).not.toContain("Silver");
  });

  it("puts the full question in the chat", () => {
    expect(questionMessage(reason)).toContain("The Product Agent");
    expect(questionMessage(reason)).toContain("Silver or gold?");
    expect(questionMessage(reason)).toContain("Why: It sets the unlock.");
  });
});

describe("a mockup offer on a question", () => {
  const plain = { question: "Where does the bell go?", why: "It sets the layout.", proposal: "", because: "" };
  const offered = { ...plain, mockupOffer: true };

  it("round-trips through the reason and ends the chat message with the offer once", () => {
    const reason = questionReason("The Product Agent", [offered]);
    expect(mockupOffered(reason)).toBe(true);
    expect(reason).toContain("\n   Mockup: offered");
    const message = questionMessage(reason);
    expect(message.endsWith("If you want, I can create a mockup for you.")).toBe(true);
    expect(message.split("If you want, I can create a mockup for you.")).toHaveLength(2);
  });

  it("keeps the mockup line out of what the agent reads back", () => {
    expect(askedIn(questionReason("A", [offered]))).toBe(askedIn(questionReason("A", [plain])));
  });

  it("reads a reason without the flag as before", () => {
    const reason = questionReason("The Product Agent", [plain, { ...plain, mockupOffer: false }]);
    expect(mockupOffered(reason)).toBe(false);
    expect(mockupShown(reason)).toBeNull();
    expect(reason).not.toContain("Mockup");
    expect(questionMessage(reason)).not.toContain("mockup");
  });

  it("reads a shown mockup", () => {
    const reason = `${questionReason("A", [plain])}\n   Mockup: shown att_1 hi-fi`;
    expect(mockupShown(reason)).toEqual({ attachmentId: "att_1", fidelity: "hi-fi" });
    expect(mockupOffered(reason)).toBe(false);
    expect(askedIn(reason)).not.toContain("Mockup");
  });
});

describe("a reply to a mockup offer", () => {
  const plain = { question: "Where does the bell go?", why: "It sets the layout.", proposal: "", because: "" };

  it("accepts a yes, and not a no or a different answer", () => {
    for (const yes of ["yes", "Yes please", "sure, go ahead", "yeah"]) expect(acceptsMockupOffer(yes)).toBe(true);
    for (const no of ["no", "no thanks", "top right", "I don't want a mockup"]) expect(acceptsMockupOffer(no)).toBe(false);
  });

  it("marks the answer note only when the question was offered and the reply accepts", () => {
    const offered = questionReason("A", [{ ...plain, mockupOffer: true }]);
    expect(mockupAccepted(answerNote(offered, "yes"))).toBe(true);
    expect(mockupAccepted(answerNote(offered, "top right"))).toBe(false);
    expect(mockupAccepted(answerNote(questionReason("A", [plain]), "yes"))).toBe(false);
  });
});
