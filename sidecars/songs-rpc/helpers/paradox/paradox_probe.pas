program paradox_probe;
{$mode objfpc}{$H+}
uses Classes, SysUtils, DB, Base64, ParadoxDS;

const PageSize = 32;
type
  TSelection = array of Int64;

procedure IncludeID(var IDs: TSelection; ID: Int64);
var
  I, J: Integer;
begin
  I := 0;
  while (I < Length(IDs)) and (IDs[I] < ID) do Inc(I);
  if I = PageSize then Exit;
  if (I < Length(IDs)) and (IDs[I] = ID) then Exit;
  if Length(IDs) < PageSize then SetLength(IDs, Length(IDs) + 1);
  for J := High(IDs) downto I + 1 do IDs[J] := IDs[J-1];
  IDs[I] := ID;
end;

function IsSelected(const IDs: TSelection; ID: Int64): Boolean;
var
  I: Integer;
begin
  for I := 0 to High(IDs) do if IDs[I] = ID then Exit(True);
  Result := False;
end;

function EncodedField(Table: TDataset; const Name: string): string;
var F: TField;
begin
  F := Table.FindField(Name);
  if Assigned(F) then Result := EncodeStringBase64(F.AsString) else Result := '';
end;

procedure WriteSong(Table: TDataset; ID: Int64; Words: TField; Strict: Boolean);
var
  Memo: TStream;
  Bytes, ErrorText: RawByteString;
  Overrides, Background: TField;
  Custom: Boolean;
begin
  ErrorText := '';
  Bytes := '';
  try
    Memo := Table.CreateBlobStream(Words, bmRead);
    try
      if Memo.Size > 2097152 then raise EReadError.Create('Oversized lyric document');
      SetLength(Bytes, Memo.Size);
      if Length(Bytes) > 0 then Memo.ReadBuffer(Bytes[1], Length(Bytes));
    finally
      Memo.Free;
    end;
  except
    on E: Exception do begin
      if Strict then raise;
      ErrorText := EncodeStringBase64(E.Message);
    end;
  end;
  Overrides := Table.FindField('Override Enabled');
  Background := Table.FindField('Default Background');
  Custom := (Assigned(Overrides) and Overrides.AsBoolean) or
            (Assigned(Background) and not Background.AsBoolean);
  WriteLn('{"RecID":', ID, ',"TitleBase64":"', EncodedField(Table, 'Title'),
          '","Author":"', EncodedField(Table, 'Author'),
          '","Copyright":"', EncodedField(Table, 'Copyright'),
          '","Administrator":"', EncodedField(Table, 'Administrator'),
          '","Number":"', EncodedField(Table, 'Song Number'),
          '","Encoding":"', TParadoxDataset(Table).InputEncoding,
          '","Custom":', LowerCase(BoolToStr(Custom, True)),
          ',"Error":"', ErrorText, '","WordsBase64":"', EncodeStringBase64(Bytes), '"}');
end;

procedure ReadSongs;
var
  Table: TParadoxDataset;
  RecID, Words: TField;
  IDs: TSelection;
  AfterID, ID: Int64;
  I, Count: Integer;
begin
  IDs := nil;
  Table := TParadoxDataset.Create(nil);
  try
    Table.TableName := ParamStr(1);
    Table.Open;
    RecID := Table.FieldByName('RecID');
    Table.FieldByName('Title');
    Words := Table.FieldByName('Words');
    if ParamStr(2) = 'page' then begin
      if ParamCount <> 3 then raise Exception.Create('Expected page cursor');
      AfterID := StrToInt64(ParamStr(3));
      Count := 0;
      while not Table.EOF do begin
        if Count >= Table.RecordCount then raise EReadError.Create('Invalid record count');
        ID := RecID.AsInteger;
        if ID > AfterID then IncludeID(IDs, ID);
        Inc(Count);
        Table.Next;
      end;
      if Count <> Table.RecordCount then raise EReadError.Create('Record count mismatch');
      Table.VerifyUnchanged;
      if Length(IDs) = 0 then Exit;
      Table.First;
    end else if ParamStr(2) = 'ids' then begin
      if (ParamCount < 3) or (ParamCount > PageSize + 2) then raise Exception.Create('Invalid selection');
      for I := 3 to ParamCount do IncludeID(IDs, StrToInt64(ParamStr(I)));
    end else if ParamCount <> 1 then raise Exception.Create('Unknown operation');
    Count := 0;
    while not Table.EOF do begin
      if Count >= Table.RecordCount then raise EReadError.Create('Unexpected extra record');
      ID := RecID.AsInteger;
      if (ParamCount = 1) or IsSelected(IDs, ID) then WriteSong(Table, ID, Words, ParamCount = 1);
      Inc(Count);
      Table.Next;
    end;
    if Count <> Table.RecordCount then raise EReadError.Create('Record count mismatch');
    Table.VerifyUnchanged;
  finally
    Table.Free;
  end;
end;

begin
  try
    if ParamCount < 1 then raise Exception.Create('Usage: ems-paradox Songs.DB [page AFTER | ids ID ...]');
    ReadSongs;
  except
    on E: Exception do begin
      WriteLn(StdErr, E.Message);
      Halt(1);
    end;
  end;
end.
