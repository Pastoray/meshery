import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const importMeshModel = vi.fn();
let mutationReturn: any = [importMeshModel, { isLoading: false, error: null }];
let sendServerEvent: (_event: any) => void = () => {};

vi.mock('lodash', () => ({
  capitalize: (s: string) => s.charAt(0).toUpperCase() + s.slice(1),
}));

vi.mock('@/components/designs/lifecycle/common', () => ({
  Loading: ({ message }: any) => <div data-testid="loading">{message}</div>,
}));

vi.mock('@/components/layout/NotificationCenter', () => {
  const ctx = (require('react') as typeof import('react')).createContext({
    operationsCenterActorRef: {
      on: (_event: any, cb: any) => {
        sendServerEvent = (event) => cb({ data: { event } });
        return { unsubscribe: () => {} };
      },
    },
  });
  return { NotificationCenterContext: ctx };
});

vi.mock('machines/operationsCenter', () => ({
  OPERATION_CENTER_EVENTS: {
    EVENT_RECEIVED_FROM_SERVER: 'event-received-from-server',
  },
}));

vi.mock('@/rtk-query/meshModel', () => ({
  useImportMeshModelMutation: () => mutationReturn,
}));

vi.mock('@/components/layout/NotificationCenter/formatters/model_registration', () => ({
  ModelImportedSection: ({ modelDetails }: any) => (
    <div data-testid="imported-section">{JSON.stringify(modelDetails || null)}</div>
  ),
  ModelImportMessages: ({ message }: any) => (
    <div data-testid="import-messages">{JSON.stringify(message || null)}</div>
  ),
}));

vi.mock('@/components/layout/NotificationCenter/formatters/error', () => ({
  ErrorMetadataFormatter: ({ metadata }: any) => (
    <div data-testid="error-metadata">{JSON.stringify(metadata || null)}</div>
  ),
}));

import FinishModelGenerateStep from './FinishModelGenerateStep';

describe('FinishModelGenerateStep', () => {
  beforeEach(() => {
    importMeshModel.mockReset();
    mutationReturn = [importMeshModel, { isLoading: false, error: null }];
  });

  it('renders a Loading message capitalized while loading', () => {
    mutationReturn = [importMeshModel, { isLoading: true, error: null }];

    render(<FinishModelGenerateStep requestBody={{}} generateType="generate" />);

    expect(screen.getByTestId('loading')).toHaveTextContent('Generateing model');
  });

  it.each([
    [
      'the network drops',
      { status: 'FETCH_ERROR', error: 'TypeError: Failed to fetch' },
      'TypeError: Failed to fetch',
    ],
    ['the session expires', { status: 401, data: 'unauthorized' }, 'unauthorized'],
    [
      'the server returns a MeshKit error',
      {
        status: 500,
        data: 'token missing',
        meshkit: {
          message: 'Failed to retrieve user token',
          suggestedRemediation: ['Log in again'],
        },
      },
      'Log in again',
    ],
    ['the error has no message', { status: 500 }, 'No further details available.'],
  ])('shows the request error when %s and no server event arrives', (_name, error, expected) => {
    mutationReturn = [importMeshModel, { isLoading: false, error }];

    render(<FinishModelGenerateStep requestBody={{}} generateType="register" />);

    expect(screen.getByRole('alert')).toHaveTextContent('Failed to import model');
    expect(screen.getByRole('alert')).toHaveTextContent(expected);
  });

  it('replaces the request error with the server event details once they arrive', () => {
    mutationReturn = [importMeshModel, { isLoading: false, error: { status: 400, data: 'bad' } }];

    render(<FinishModelGenerateStep requestBody={{}} generateType="register" />);
    act(() =>
      sendServerEvent({ action: 'register', metadata: { error: { code: 'meshery-server-1' } } }),
    );

    expect(screen.getByTestId('error-metadata')).toHaveTextContent('meshery-server-1');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the request error when the server event has no error details', () => {
    mutationReturn = [importMeshModel, { isLoading: false, error: { status: 400, data: 'bad' } }];

    render(<FinishModelGenerateStep requestBody={{}} generateType="register" />);
    act(() => sendServerEvent({ action: 'register' }));

    expect(screen.getByRole('alert')).toHaveTextContent('bad');
  });

  it('invokes importMeshModel on mount with the request body', () => {
    render(<FinishModelGenerateStep requestBody={{ foo: 'bar' }} generateType="generate" />);

    expect(importMeshModel).toHaveBeenCalledWith({ importBody: { foo: 'bar' } });
  });

  it('renders import messages and imported section in the success state', () => {
    render(<FinishModelGenerateStep requestBody={{}} generateType="generate" />);

    expect(screen.getByTestId('import-messages')).toBeInTheDocument();
    expect(screen.getByTestId('imported-section')).toBeInTheDocument();
  });
});
