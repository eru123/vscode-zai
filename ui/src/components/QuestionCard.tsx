import { useEffect, useRef, useState } from 'react';
import type { QuestionRequest } from '../store';

interface QuestionCardProps {
  request: QuestionRequest;
  onAnswer: (id: string, text: string) => void;
}

export default function QuestionCard({ request, onAnswer }: QuestionCardProps) {
  const [value, setValue] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [request.id]);

  const submit = (text: string) => {
    const answer = text.trim();
    if (submitted || !answer) {
      return;
    }
    setSubmitted(true);
    onAnswer(request.id, answer);
  };

  return (
    <section className="pending-card question-card" aria-label="Question from ZAI">
      <div className="pending-card-title">
        <i className="codicon codicon-question" aria-hidden="true" />
        <span>{request.question}</span>
      </div>
      {request.options && request.options.length > 0 && (
        <div className="question-options">
          {request.options.map((option) => (
            <button
              key={option}
              type="button"
              className="question-option"
              disabled={submitted}
              onClick={() => submit(option)}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      <form
        className="question-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit(value);
        }}
      >
        <input
          ref={inputRef}
          type="text"
          value={value}
          placeholder="Type an answer…"
          aria-label="Your answer"
          disabled={submitted}
          onChange={(event) => setValue(event.target.value)}
        />
        <button type="submit" className="primary-button" disabled={submitted || value.trim().length === 0}>
          Answer
        </button>
      </form>
      {submitted && <span className="pending-waiting">Waiting for ZAI…</span>}
    </section>
  );
}
